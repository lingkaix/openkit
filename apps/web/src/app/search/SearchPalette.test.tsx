import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { operationsKeys } from '../../screens/operations/data';
import { CoreClientProvider } from '../core-client';
import { SearchPalette } from './SearchPalette';

const QUERY = 'planning';
const RESPONSE = {
  items: [{ kind: 'thread', id: 'private-thread', workspaceId: 'ws1', title: 'Private plan' }],
};

/** Controls transport completion independently of query cancellation. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

/** Uses the published search and discovery hooks with the production stale time (the AppSearch rules the palette keeps). */
function searchHarness(search = vi.fn().mockResolvedValue(RESPONSE)) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
  });
  const client = {
    core: { meta: vi.fn().mockResolvedValue({}) },
    operations: {
      'workspace.list': vi.fn().mockResolvedValue({
        items: [{ workspace: { id: 'ws1', name: 'Team' } }],
      }),
      'app.search': search,
    },
  } as unknown as CoreClient;
  const mount = () =>
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter>
            <SearchPalette onClose={() => {}} />
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );
  // The palette searches as the query settles; there is no submit step.
  const submit = async () => {
    const field = screen.getByRole('searchbox', { name: 'Search' });
    await userEvent.type(field, QUERY);
  };
  return { mount, queryClient, search, submit };
}

describe('current search observations', () => {
  it('hides prior hits while a current search read is paused', async () => {
    const { mount, queryClient, search, submit } = searchHarness();
    mount();
    await submit();
    await screen.findByRole('menuitem', { name: 'Private plan' });
    try {
      onlineManager.setOnline(false);
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: operationsKeys.search(QUERY), exact: true });
      });
      expect(queryClient.getQueryState(operationsKeys.search(QUERY))?.fetchStatus).toBe('paused');
      expect(search).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(screen.queryByRole('menuitem', { name: 'Private plan' })).not.toBeInTheDocument()
      );
    } finally {
      onlineManager.setOnline(true);
    }
    expect(await screen.findByRole('menuitem', { name: 'Private plan' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
  });

  it.each([401, 403, 500])(
    'hides prior private hits after a current %s and during retry',
    async (status) => {
      const { mount, queryClient, search, submit } = searchHarness();
      mount();
      await submit();
      expect(await screen.findByRole('menuitem', { name: 'Private plan' })).not.toHaveAttribute(
        'aria-disabled',
        'true'
      );
      search.mockRejectedValueOnce(new ApiCallError(status, 'Private failure body'));
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: operationsKeys.search(QUERY), exact: true });
      });
      expect(await screen.findByText("Couldn't search.")).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'Private plan' })).not.toBeInTheDocument();
      expect(screen.queryByText('No matching names.')).not.toBeInTheDocument();
      const current = deferred<typeof RESPONSE>();
      search.mockImplementationOnce(() => current.promise);
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(search).toHaveBeenCalledTimes(3));
      expect(screen.queryByRole('menuitem', { name: 'Private plan' })).not.toBeInTheDocument();
      await act(async () => {
        current.resolve({ items: [{ ...RESPONSE.items[0]!, title: 'Current plan' }] });
        await current.promise;
      });
      expect(await screen.findByRole('menuitem', { name: 'Current plan' })).not.toHaveAttribute(
        'aria-disabled',
        'true'
      );
      expect(screen.queryByText('Private plan')).not.toBeInTheDocument();
    }
  );

  it('checks a fresh cached query before showing hits on a later mount', async () => {
    const { mount, search, submit } = searchHarness();
    const previous = mount();
    await submit();
    await screen.findByRole('menuitem', { name: 'Private plan' });
    previous.unmount();
    const current = deferred<typeof RESPONSE>();
    search.mockImplementationOnce(() => current.promise);
    mount();
    await submit();
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('menuitem', { name: 'Private plan' })).not.toBeInTheDocument();
    await act(async () => {
      current.resolve({ items: [{ ...RESPONSE.items[0]!, title: 'Current plan' }] });
      await current.promise;
    });
    expect(await screen.findByRole('menuitem', { name: 'Current plan' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  it('does not reuse a departed mount transport for a later search', async () => {
    const previousRead = deferred<typeof RESPONSE>();
    const currentRead = deferred<typeof RESPONSE>();
    const search = vi
      .fn()
      .mockImplementationOnce(() => previousRead.promise)
      .mockImplementationOnce(() => currentRead.promise);
    const { mount, submit } = searchHarness(search);
    const previous = mount();
    await submit();
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    previous.unmount();
    mount();
    await submit();
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
    await act(async () => {
      previousRead.resolve(RESPONSE);
      await previousRead.promise;
    });
    expect(screen.queryByRole('menuitem', { name: 'Private plan' })).not.toBeInTheDocument();
    await act(async () => {
      currentRead.resolve({ items: [{ ...RESPONSE.items[0]!, title: 'Current plan' }] });
      await currentRead.promise;
    });
    expect(await screen.findByRole('menuitem', { name: 'Current plan' })).not.toHaveAttribute(
      'aria-disabled',
      'true'
    );
  });

  it('shows a plain truncation notice only when app.search reports truncated results', async () => {
    const truncatedNotice = 'Not all matches are shown. Narrow your search to see the others.';
    const untruncated = searchHarness(vi.fn().mockResolvedValue(RESPONSE));
    const first = untruncated.mount();
    await untruncated.submit();
    await screen.findByRole('menuitem', { name: 'Private plan' });
    expect(screen.queryByText(truncatedNotice)).not.toBeInTheDocument();
    first.unmount();

    const truncated = searchHarness(vi.fn().mockResolvedValue({ ...RESPONSE, truncated: true }));
    truncated.mount();
    await truncated.submit();
    await screen.findByRole('menuitem', { name: 'Private plan' });
    expect(await screen.findByText(truncatedNotice)).toBeInTheDocument();
  });
});
