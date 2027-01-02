import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { SURFACE_ELEMENTS } from '../../app/routes';
import { readSentChanges } from '../../app/sent-change';
import { deferred } from '../../test/deferred';
import { deniedCommands } from '../../test/observed-commands';
import { coreFailure } from '../../test/operation-failure';
import {
  failedResultRead,
  leaveChange,
  lookAgain,
  pressPastDeadline,
  repeatLabel,
  retryResultRead,
  unknownOutcome,
} from '../../test/sent-change';

const KEY = 'dGVzdC1vbmx5LW1hc3Rlci1rZXktbXVzdC1ub3QtbGVhaw==';
const POISON = 'okt_FAKE_ce9b';
const STATUS = {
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

describe('Vault administration', () => {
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
    expect(client.operations['vault.unlock']).toHaveBeenCalledExactlyOnceWith(
      {},
      { requestId: expect.any(String) }
    );
    expect(screen.getByRole('button', { name: 'Unlock' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Lock' }));
    expect(await screen.findByText('Vault is locked.')).toBeInTheDocument();
    expect(client.operations['vault.lock']).toHaveBeenCalledExactlyOnceWith(
      {},
      { requestId: expect.any(String) }
    );
    expect(client.operations['vault.status']).toHaveBeenCalledTimes(3);
    expect(container.innerHTML).not.toContain(KEY);
    expect(container.innerHTML).not.toContain(POISON);
    expectSafeCaches(queryClient);
    expect(queryClient.getQueryData(['settings', 'vault-admin'])).toEqual({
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
        vi.mocked(client.operations['vault.unlock']).mockImplementationOnce(
          deniedCommands(queryClient, coreFailure(403, 'forbidden', KEY))['vault.unlock']
        );
        vi.mocked(client.operations['vault.status']).mockRejectedValueOnce(
          new ApiCallError(403, KEY)
        );
        await unlock();
      } else {
        vi.mocked(client.operations['vault.lock']).mockImplementationOnce(
          deniedCommands(queryClient, coreFailure(403, 'forbidden', POISON))['vault.lock']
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

  it.each([
    [400, 'vault_unlock_failed', 'Vault unlock failed.'],
    [429, 'vault_unlock_rate_limited', 'Vault unlock rate limit exceeded.'],
    [500, null, null],
  ] as const)(
    'clears the key after an unsuccessful unlock (%i) without resubmitting',
    async (status, code, reason) => {
      const client = makeClient();
      vi.mocked(client.operations['vault.unlock']).mockRejectedValueOnce(
        code
          ? await coreFailure(status, code, reason)
          : new ApiCallError(status, `${POISON} ${KEY}`)
      );
      const { container, queryClient } = renderScreen(client);
      await unlock();
      await screen.findByRole('alert');
      expect(screen.queryByLabelText('Master key (base64)')).not.toBeInTheDocument();
      expect(container.innerHTML).not.toContain(KEY);
      expect(container.innerHTML).not.toContain(POISON);
      expectSafeCaches(queryClient);
      if (reason)
        expect(
          within(screen.getByRole('alert')).getByText(
            status === 400
              ? 'The Vault is still locked. Check the Vault key file on the server and try again.'
              : 'Too many failed attempts. Wait a few minutes, then try again.'
          )
        ).toBeVisible();
      else {
        const user = userEvent.setup();
        expect(screen.getByText(unknownOutcome.unlockVault)).toBeVisible();
        expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
        await lookAgain(user);
        await leaveChange(user);
        await waitFor(() => expect(screen.queryByText(unknownOutcome.unlockVault)).toBeNull());
      }
      expect(client.operations['vault.unlock']).toHaveBeenCalledTimes(1);
      expect(client.operations['vault.lock']).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Unlock' })).toBeEnabled();
    }
  );

  it.each(['unlock', 'lock'] as const)(
    'allows no second Lock or Unlock while one is being sent (%s)',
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
      expect(screen.getByRole('button', { name: 'Lock' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Unlock' })).toBeDisabled();
      if (action === 'lock') expect(screen.getByLabelText('Shared MCP secret value')).toBeEnabled();
      expectSafeCaches(queryClient);
      await act(async () => finish());
      await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
      expect(client.operations[method]).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['unavailable', 'denied'])(
    'retries only the status read after a confirmed Vault lock when status is %s',
    async (failure) => {
      const user = userEvent.setup();
      const client = makeClient();
      const status = vi.mocked(client.operations['vault.status']);
      const pending = deferred<Awaited<ReturnType<typeof status>>>();
      const error =
        failure === 'denied' ? await coreFailure(403, 'forbidden', POISON) : new TypeError(POISON);
      status.mockResolvedValueOnce({
        ...STATUS,
        state: 'available',
        diagnostic: 'Vault is available.',
      });
      renderScreen(client);
      await screen.findByText('Vault is available.');
      const before = status.mock.calls.length;
      status.mockReturnValueOnce(pending.promise);
      const lock = () => screen.getByRole('button', { name: 'Lock' });
      await user.click(lock());
      await waitFor(() => expect(status.mock.calls.length).toBeGreaterThan(before));
      expect(client.operations['vault.lock']).toHaveBeenCalledOnce();
      expect(lock()).toBeDisabled();

      await act(async () => pending.reject(error));
      const alert = await screen.findByRole('alert');
      if (failure === 'denied') {
        expect(alert).toHaveTextContent(/was locked/i);
        expect(alert).toHaveTextContent(/access/i);
        expect(screen.queryByText('Vault is available.')).toBeNull();
        expect(screen.queryByText('available')).toBeNull();
      } else {
        expect(alert).toHaveTextContent(failedResultRead);
      }
      expect(document.body.textContent).not.toContain(POISON);
      for (const action of screen.queryAllByRole('button', { name: 'Lock' }))
        expect(action).toBeDisabled();
      const retry = screen.getByRole('button', { name: /^(Try again|Retry)$/ });
      expect(within(alert).getByRole('button', { name: 'Try again' })).toBe(retry);
      const attempts = status.mock.calls.length;
      await user.click(retry);
      await screen.findByText('Vault is locked.');
      expect(status.mock.calls.length).toBeGreaterThan(attempts);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(lock()).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Unlock' })).toBeEnabled();
      expect(client.operations['vault.lock']).toHaveBeenCalledOnce();
      expect(client.operations['vault.unlock']).not.toHaveBeenCalled();
    }
  );

  it('rechecks status after a failed lock without repeating it', async () => {
    const client = makeClient();
    vi.mocked(client.operations['vault.status'])
      .mockResolvedValueOnce({ ...STATUS, state: 'available' })
      .mockResolvedValueOnce({ ...STATUS, state: 'available' });
    vi.mocked(client.operations['vault.lock']).mockRejectedValueOnce(new Error(POISON));
    const { queryClient } = renderScreen(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Lock' }));
    await screen.findByRole('alert');
    await screen.findByText(unknownOutcome.lockVault);
    expect(await screen.findByLabelText('Shared MCP secret value')).toBeEnabled();
    expectSafeCaches(queryClient);
    await lookAgain(userEvent.setup());
    await screen.findByText('locked', { exact: true });
    expect(screen.queryByLabelText('Shared MCP secret value')).not.toBeInTheDocument();
    expect(client.operations['vault.lock']).toHaveBeenCalledTimes(1);
    expect(client.operations['vault.unlock']).not.toHaveBeenCalled();
  });

  // A-web-late-answer-D4
  it('shows a late lock with its own Try again beside the refusal of the next one', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    const available = { ...STATUS, state: 'available' as const, diagnostic: 'Vault is available.' };
    const status = vi.mocked(client.operations['vault.status']).mockResolvedValue(available);
    const late = deferred<typeof STATUS>();
    const lock = vi
      .mocked(client.operations['vault.lock'])
      .mockReturnValueOnce(late.promise)
      .mockRejectedValue(await coreFailure(400, 'invalid_request', 'Invalid request.'));
    renderScreen(client);
    const press = () => screen.getByRole('button', { name: 'Lock' });
    await screen.findByText('Vault is available.');
    await waitFor(() => expect(press()).toBeEnabled());
    await pressPastDeadline(press());
    await leaveChange(user);
    await waitFor(() => expect(press()).toBeEnabled());
    await user.click(press());
    await waitFor(() => expect(lock).toHaveBeenCalledTimes(2));
    const refusal = await screen.findByRole('alert');
    await waitFor(() => expect(press()).toBeEnabled());

    status.mockRejectedValue(new TypeError('Failed to fetch'));
    await act(async () => late.resolve(STATUS));
    await screen.findByText(failedResultRead);
    expect(refusal).toBeVisible();
    status.mockResolvedValue(STATUS);
    await retryResultRead(user);
    await screen.findByText('Vault is locked.');
    expect(screen.queryByText(failedResultRead)).toBeNull();
    expect(lock).toHaveBeenCalledTimes(2);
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
    const readAgain = screen.queryByRole('button', { name: 'Read again' });
    for (const button of screen.getAllByRole('button'))
      if (button !== readAgain) expect(button).toBeDisabled();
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

it('keeps the Vault lock usable while a shared secret write is being sent or has no answer', async () => {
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
  const lock = () => screen.getByRole('button', { name: 'Lock' });
  const expectValueHidden = () => {
    expect(document.body.innerHTML).not.toContain(POISON);
    expect(JSON.stringify(readSentChanges(client))).not.toContain(POISON);
  };
  expect(lock()).toBeEnabled();
  expect(material).toHaveValue('');
  expectValueHidden();
  expect(client.operations['vault.lock']).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(await screen.findByText(unknownOutcome.saveSecret)).toBeVisible();
  expect(lock()).toBeEnabled();
  expectValueHidden();
  expectSafeCaches(queryClient);
  vi.mocked(client.operations['vault.status']).mockResolvedValue(STATUS);
  await userEvent.click(lock());
  await screen.findByText('locked', { exact: true });
  expect(client.operations['vault.lock']).toHaveBeenCalledOnce();
  expect(screen.getByText(unknownOutcome.saveSecret)).toBeVisible();
  expectValueHidden();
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
    await screen.findByText("Couldn't refresh Vault status.", { exact: false })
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
