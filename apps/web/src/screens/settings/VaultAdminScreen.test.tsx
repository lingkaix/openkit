import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { SURFACE_ELEMENTS } from '../../app/routes';
import { surfaceById, surfacesInGroup } from '../../app/surfaces';

const KEY = 'dGVzdC1vbmx5LW1hc3Rlci1rZXktbXVzdC1ub3QtbGVhaw==';
const POISON = 'okt_FAKE_ce9b';
const STATUS = {
  backendKind: 'encrypted-file' as const,
  state: 'locked' as const,
  diagnostic: 'Vault is locked.',
  secret: POISON,
};

/** Deployment lifecycle and redacted shared-MCP inventory operations are available. */
function makeClient(): CoreClient {
  return {
    app: {},
    operations: {
      'vault.status': vi.fn().mockResolvedValue(STATUS),
      'vault.unlock': vi.fn().mockResolvedValue({ ...STATUS, state: 'available' }),
      'vault.lock': vi.fn().mockResolvedValue(STATUS),
      'vault.server-mcp-secret-create': vi.fn(),
      'vault.server-mcp-reference-list': vi.fn().mockResolvedValue({ items: [] }),
      'vault.server-mcp-grant-list': vi.fn().mockResolvedValue({ items: [] }),
      'vault.server-mcp-injection-plan-list': vi.fn().mockResolvedValue({ items: [] }),
      'vault.server-mcp-injection-receipt-list': vi.fn().mockResolvedValue({ items: [] }),
      'vault.server-use-list': vi.fn().mockResolvedValue({ vaultUseRecords: [] }),
    },
  } as unknown as CoreClient;
}

/** Render the production route mapping without a selected Workspace. */
function renderScreen(client: CoreClient) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          {SURFACE_ELEMENTS['vault-admin'] ?? null}
        </CoreClientProvider>
      </QueryClientProvider>
    ),
    queryClient,
  };
}

/** Trigger unlock through the explicit action. */
async function unlock() {
  await userEvent.click(await screen.findByRole('button', { name: 'Unlock' }));
}

/** Check both caches, including mutation variables and errors, for secret retention. */
function expectSafeCaches(queryClient: QueryClient) {
  const states = [
    ...queryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.state),
    ...queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state),
  ];
  const bytes = JSON.stringify(states, (_key, value) =>
    value instanceof Error ? { ...value, message: value.message, stack: value.stack } : value
  );
  expect(bytes).not.toContain(KEY);
  expect(bytes).not.toContain(POISON);
}

describe('Vault backend administration', () => {
  it('registers a Tier-A Settings Administration surface', () => {
    expect(surfaceById('vault-admin')).toMatchObject({
      title: 'Vault backend',
      path: '/settings/vault-admin',
      tier: 'A',
      nav: 'settings-admin',
    });
    expect(surfacesInGroup('settings-admin').map(({ id }) => id)).toContain('vault-admin');
  });

  it('reads status, explicitly unlocks with only the key, then locks and refreshes status', async () => {
    const client = makeClient();
    const { container, queryClient } = renderScreen(client);
    expect(await screen.findByText('Vault is locked.')).toBeInTheDocument();
    expect(client.operations['vault.status']).toHaveBeenCalledExactlyOnceWith({});
    expect(screen.queryByLabelText('Master key (base64)')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Lock' })).toBeDisabled();
    expect(client.operations['vault.unlock']).not.toHaveBeenCalled();
    vi.mocked(client.operations['vault.status']).mockResolvedValueOnce({
      ...STATUS,
      state: 'available',
      diagnostic: 'Vault is available.',
    });
    await unlock();
    expect(await screen.findByText('Vault is available.')).toBeInTheDocument();
    expect(client.operations['vault.unlock']).toHaveBeenCalledExactlyOnceWith({});
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Lock' }));
    expect(await screen.findByText('Vault is locked.')).toBeInTheDocument();
    expect(client.operations['vault.lock']).toHaveBeenCalledExactlyOnceWith({});
    expect(client.operations['vault.status']).toHaveBeenCalledTimes(3);
    expect(container.innerHTML).not.toContain(KEY);
    expect(container.innerHTML).not.toContain(POISON);
    expectSafeCaches(queryClient);
    expect(queryClient.getQueryData(['settings', 'vault-admin'])).toEqual({
      backendKind: 'encrypted-file',
      state: 'locked',
      diagnostic: 'Vault is locked.',
    });
  });

  it.each([401, 403])('recovers initial %s denial without mutating', async (status) => {
    const client = makeClient();
    vi.mocked(client.operations['vault.status']).mockRejectedValueOnce(
      new ApiCallError(status, POISON)
    );
    const { container, queryClient } = renderScreen(client);
    await screen.findByText('Access denied');
    expect(container.querySelector('input')).toBeNull();
    expect(container.innerHTML).not.toContain(POISON);
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Vault is locked.');
    expect(client.operations['vault.unlock']).not.toHaveBeenCalled();
    expect(client.operations['vault.lock']).not.toHaveBeenCalled();
    expectSafeCaches(queryClient);
  });

  it.each(['unlock', 'lock', 'refetch'] as const)(
    'hides prior status on %s denial and recovers without replay',
    async (action) => {
      const client = makeClient();
      if (action === 'lock')
        vi.mocked(client.operations['vault.status']).mockResolvedValueOnce({
          ...STATUS,
          state: 'available',
        });
      const { container, queryClient } = renderScreen(client);
      await screen.findByText('Vault is locked.');
      if (action === 'refetch') {
        vi.mocked(client.operations['vault.status']).mockRejectedValueOnce(
          new ApiCallError(401, POISON)
        );
        await act(() => queryClient.invalidateQueries({ queryKey: ['settings', 'vault-admin'] }));
      } else if (action === 'unlock') {
        vi.mocked(client.operations['vault.unlock']).mockRejectedValueOnce(
          new ApiCallError(403, KEY)
        );
        vi.mocked(client.operations['vault.status']).mockRejectedValueOnce(
          new ApiCallError(403, KEY)
        );
        await unlock();
      } else {
        vi.mocked(client.operations['vault.lock']).mockRejectedValueOnce(
          new ApiCallError(403, POISON)
        );
        vi.mocked(client.operations['vault.status']).mockRejectedValueOnce(
          new ApiCallError(403, POISON)
        );
        await userEvent.click(screen.getByRole('button', { name: 'Lock' }));
      }
      await screen.findByText('Access denied');
      expect(screen.queryByText('Vault is locked.')).not.toBeInTheDocument();
      expect(container.innerHTML).not.toContain(KEY);
      expect(container.innerHTML).not.toContain(POISON);
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await screen.findByText('Vault is locked.');
      expect(screen.queryByLabelText('Master key (base64)')).not.toBeInTheDocument();
      expect(client.operations['vault.unlock']).toHaveBeenCalledTimes(action === 'unlock' ? 1 : 0);
      expect(client.operations['vault.lock']).toHaveBeenCalledTimes(action === 'lock' ? 1 : 0);
      expect(client.operations['vault.status']).toHaveBeenCalledTimes(3);
      expectSafeCaches(queryClient);
    }
  );

  it.each([400, 429, 500])(
    'clears failed unlock input and safely retries a %s error without resubmitting',
    async (status) => {
      const client = makeClient();
      vi.mocked(client.operations['vault.unlock']).mockRejectedValueOnce(
        new ApiCallError(status, `${POISON} ${KEY}`)
      );
      const { container, queryClient } = renderScreen(client);
      await unlock();
      await screen.findByRole('alert');
      expect(screen.queryByLabelText('Master key (base64)')).not.toBeInTheDocument();
      expect(container.innerHTML).not.toContain(KEY);
      expect(container.innerHTML).not.toContain(POISON);
      expectSafeCaches(queryClient);
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
      expect(client.operations['vault.unlock']).toHaveBeenCalledTimes(1);
      expect(client.operations['vault.lock']).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Unlock' })).toBeEnabled();
    }
  );

  it.each(['unlock', 'lock'] as const)(
    'blocks edits and overlapping actions while %s is pending',
    async (action) => {
      const client = makeClient();
      const method = action === 'unlock' ? 'vault.unlock' : 'vault.lock';
      if (action === 'lock')
        vi.mocked(client.operations['vault.status']).mockResolvedValueOnce({
          ...STATUS,
          state: 'available',
        });
      let finish = () => {};
      vi.mocked(client.operations[method]).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(STATUS);
          })
      );
      const { queryClient } = renderScreen(client);
      if (action === 'unlock') await unlock();
      else await userEvent.click(await screen.findByRole('button', { name: 'Lock' }));
      expect(await screen.findByRole('status')).toBeInTheDocument();
      expect(screen.queryByLabelText('Master key (base64)')).not.toBeInTheDocument();
      for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
      expectSafeCaches(queryClient);
      await act(async () => finish());
      await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
      expect(client.operations[method]).toHaveBeenCalledTimes(1);
    }
  );

  it('rechecks status after a failed lock without repeating it', async () => {
    const client = makeClient();
    vi.mocked(client.operations['vault.status']).mockResolvedValueOnce({
      ...STATUS,
      state: 'available',
    });
    vi.mocked(client.operations['vault.lock']).mockRejectedValueOnce(new Error(POISON));
    const { queryClient } = renderScreen(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Lock' }));
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: 'Lock' })).toBeDisabled();
    expect(screen.queryByLabelText('Shared MCP secret value')).not.toBeInTheDocument();
    expectSafeCaches(queryClient);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('locked', { exact: true });
    expect(client.operations['vault.lock']).toHaveBeenCalledTimes(1);
    expect(client.operations['vault.unlock']).not.toHaveBeenCalled();
  });

  it('waits for the post-unlock status read and handles its failure without replay', async () => {
    const client = makeClient();
    renderScreen(client);
    await screen.findByText('Vault is locked.');
    let fail = () => {};
    vi.mocked(client.operations['vault.status']).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(new ApiCallError(500, POISON));
        })
    );
    await unlock();
    await waitFor(() => expect(client.operations['vault.status']).toHaveBeenCalledTimes(2));
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
    await act(async () => fail());
    await screen.findByRole('alert');
    expect(screen.getByText('Vault is locked.')).toBeInTheDocument();
    expect(screen.getByText('Retained')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Vault is locked.');
    expect(client.operations['vault.unlock']).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Master key (base64)')).not.toBeInTheDocument();
  });

  it('redacts secret-shaped diagnostic text before caching', async () => {
    const client = makeClient();
    vi.mocked(client.operations['vault.status']).mockResolvedValueOnce({
      ...STATUS,
      diagnostic: `Failure: ${POISON}`,
    });
    const { container, queryClient } = renderScreen(client);
    await screen.findByText('Failure: [redacted]');
    expect(container.innerHTML).not.toContain(POISON);
    expectSafeCaches(queryClient);
  });

  it('blocks both actions when unavailable', async () => {
    const client = makeClient();
    vi.mocked(client.operations['vault.status']).mockResolvedValueOnce({
      ...STATUS,
      state: 'unavailable',
    });
    renderScreen(client);
    await screen.findByText('unavailable');
    expect(screen.queryByLabelText('Master key (base64)')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Lock' })).toBeDisabled();
  });

  it('retries status failure without leaking errors or mutating', async () => {
    const client = makeClient();
    vi.mocked(client.operations['vault.status']).mockRejectedValueOnce(new Error(POISON));
    const { container, queryClient } = renderScreen(client);
    await screen.findByRole('alert');
    expect(container.innerHTML).not.toContain(POISON);
    expectSafeCaches(queryClient);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Vault is locked.');
    expect(client.operations['vault.unlock']).not.toHaveBeenCalled();
    expect(client.operations['vault.lock']).not.toHaveBeenCalled();
  });
});

it('blocks Vault lock during a pending shared-MCP material write', async () => {
  const client = makeClient();
  vi.mocked(client.operations['vault.status']).mockResolvedValue({ ...STATUS, state: 'available' });
  let finish = () => {};
  vi.mocked(client.operations['vault.server-mcp-secret-create']).mockImplementationOnce(
    () =>
      new Promise<never>((_resolve, reject) => {
        finish = () => reject(new Error(POISON));
      })
  );
  const { queryClient } = renderScreen(client);
  const material = await screen.findByLabelText('Shared MCP secret value');
  await waitFor(() => expect(material).toBeEnabled());
  await userEvent.type(material, POISON);
  await userEvent.click(screen.getByRole('button', { name: 'Add shared MCP secret' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  await waitFor(() =>
    expect(client.operations['vault.server-mcp-secret-create']).toHaveBeenCalledTimes(1)
  );
  expect(screen.getByRole('button', { name: 'Lock' })).toBeDisabled();
  expect(material).toHaveValue('');
  expect(client.operations['vault.lock']).not.toHaveBeenCalled();
  await act(async () => finish());
  await waitFor(() => expect(screen.getByRole('button', { name: 'Lock' })).toBeEnabled());
  expectSafeCaches(queryClient);
});

it('keeps retained Vault status marked with the original fetch time after failure, then hides it on denial', async () => {
  const client = makeClient();
  const status = vi.mocked(client.operations['vault.status']);
  const { container } = renderScreen(client);
  await screen.findByText('Vault is locked.');
  const first = container.querySelector('time')?.getAttribute('dateTime');
  expect(first).toBeTruthy();
  const page = container;
  expect(within(page).getByText('Fresh')).toBeInTheDocument();

  status.mockRejectedValueOnce(new ApiCallError(500, 'private'));
  await userEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
  expect(
    await screen.findByText("Couldn't refresh Vault backend status.", { exact: false })
  ).toBeInTheDocument();
  expect(screen.getByText('Vault is locked.')).toBeInTheDocument();
  expect(within(page).getByText('Retained')).toBeInTheDocument();
  expect(container.querySelector('time')?.getAttribute('dateTime')).toBe(first);

  status.mockRejectedValueOnce(new ApiCallError(403, 'denied'));
  await userEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]!);
  expect(await screen.findByText('Access denied')).toBeInTheDocument();
  expect(screen.queryByText('Vault is locked.')).not.toBeInTheDocument();
  expect(within(page).queryByText('Retained')).not.toBeInTheDocument();
  expect(within(page).queryByText('Fresh')).not.toBeInTheDocument();
});
