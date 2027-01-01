import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { SURFACE_ELEMENTS } from '../../app/routes';
import { readSentChanges } from '../../app/sent-change';
import { coreFailure } from '../../test/operation-failure';
import { leaveChange, lookLabel, repeatLabel, unknownOutcome } from '../../test/sent-change';

const POISON = '/private/backup/okt_FAKE_6e09';
const BACKUP_ID = 'drb_00000000-0000-76fe-b8e8-0165f027791b';
const RESPONSE = {
  backupId: BACKUP_ID,
  manifest: {
    backupMode: 'hot',
    consistency: 'crash-consistent',
    backupStartedAt: '2026-09-14T10:00:00.000Z',
    backupCompletedAt: '2026-09-14T10:01:00.000Z',
    contentInventory: [{ path: POISON }],
    extensions: { secret: POISON },
    lineage: { path: POISON },
  },
  fileCount: 12,
  totalBytes: 4096,
  checkedFiles: [POISON, 'another-private-file'],
  backupRoot: POISON,
  token: POISON,
};

/** Minimal deployment client: no Workspace or credential-bearing calls are available. */
function makeClient(): CoreClient {
  return {
    core: { meta: async () => ({}) },
    operations: {
      'backup.create': vi.fn().mockResolvedValue(RESPONSE),
      'backup.verify': vi.fn().mockResolvedValue(RESPONSE),
    },
  } as unknown as CoreClient;
}

/** Exercise the production surface mapping without selecting a Workspace. */
function renderScreen(
  client: CoreClient,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5_000 } } })
) {
  return {
    ...render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          {SURFACE_ELEMENTS['data-root-backup'] ?? null}
        </CoreClientProvider>
      </QueryClientProvider>
    ),
    queryClient,
  };
}

describe('Deployment data-root backup', () => {
  it('shows create and verify actions immediately without a client authority probe', async () => {
    const client = makeClient();
    renderScreen(client);
    expect(await screen.findByRole('button', { name: 'Create backup' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Verify backup' })).toBeDisabled();
  });

  it('creates explicitly without arguments, projects safe fields, then verifies the returned ID', async () => {
    const client = makeClient();
    const { container, queryClient } = renderScreen(client);
    const create = await screen.findByRole('button', { name: 'Create backup' });
    expect(client.operations['backup.create']).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Verify backup' })).toBeDisabled();
    await userEvent.click(create);
    expect(await screen.findByText('Backup created')).toBeInTheDocument();
    expect(client.operations['backup.create']).toHaveBeenCalledExactlyOnceWith(
      {},
      { requestId: expect.any(String) }
    );
    expect(screen.getByDisplayValue(BACKUP_ID)).toBeInTheDocument();
    for (const value of [
      'hot',
      'crash-consistent',
      '12',
      '4096',
      '2',
      RESPONSE.manifest.backupStartedAt,
      RESPONSE.manifest.backupCompletedAt,
    ]) {
      expect(screen.getByText(value)).toBeInTheDocument();
    }
    await userEvent.click(screen.getByRole('button', { name: 'Verify backup' }));
    expect(await screen.findByText('Backup verified')).toBeInTheDocument();
    expect(client.operations['backup.verify']).toHaveBeenCalledExactlyOnceWith({
      backupId: BACKUP_ID,
    });
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      act(() => void window.dispatchEvent(new Event('offline')));
      expect(create).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Verify backup' })).toBeDisabled();
      expect(screen.getByDisplayValue(BACKUP_ID)).toBeInTheDocument();
      expect(screen.getByText('Backup verified')).toBeInTheDocument();
    } finally {
      online.mockRestore();
      act(() => void window.dispatchEvent(new Event('online')));
    }
    expect(container.innerHTML).not.toContain(POISON);
    expect(container.innerHTML).not.toContain('another-private-file');
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state.data)
      )
    ).not.toContain(POISON);
  });

  it('verifies a known ID without creating a backup and rejects path input', async () => {
    const client = makeClient();
    renderScreen(client);
    const input = await screen.findByLabelText('Backup ID');
    await userEvent.type(input, '../private');
    expect(screen.getByRole('button', { name: 'Verify backup' })).toBeDisabled();
    await userEvent.clear(input);
    await userEvent.type(input, `  ${BACKUP_ID}  `);
    await userEvent.click(screen.getByRole('button', { name: 'Verify backup' }));
    expect(await screen.findByText('Backup verified')).toBeInTheDocument();
    expect(client.operations['backup.verify']).toHaveBeenCalledExactlyOnceWith({
      backupId: BACKUP_ID,
    });
    expect(client.operations['backup.create']).not.toHaveBeenCalled();
  });

  it.each([401, 403])(
    'handles initial %s denial on create and recovers without credentials',
    async (status) => {
      const client = makeClient();
      vi.mocked(client.operations['backup.create']).mockRejectedValueOnce(
        await coreFailure(status, status === 401 ? 'unauthorized' : 'forbidden', POISON)
      );
      const { container } = renderScreen(client);
      await userEvent.click(await screen.findByRole('button', { name: 'Create backup' }));
      expect(await screen.findByText('Access denied')).toBeInTheDocument();
      expect(container.querySelector('input')).toBeNull();
      expect(container.innerHTML).not.toContain(POISON);
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByRole('button', { name: 'Create backup' })).toBeInTheDocument();
      expect(client.operations['backup.create']).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['backup.create', 'backup.verify'] as const)(
    'clears prior records on %s denial; Retry never replays a mutation',
    async (method) => {
      const client = makeClient();
      const { container } = renderScreen(client);
      await userEvent.click(await screen.findByRole('button', { name: 'Create backup' }));
      await screen.findByText('Backup created');
      vi.mocked(client.operations[method]).mockRejectedValueOnce(
        await coreFailure(403, 'forbidden', POISON)
      );
      await userEvent.click(
        screen.getByRole('button', {
          name: method === 'backup.create' ? 'Create backup' : 'Verify backup',
        })
      );
      expect(await screen.findByText('Access denied')).toBeInTheDocument();
      expect(container.innerHTML).not.toContain(BACKUP_ID);
      expect(container.innerHTML).not.toContain(POISON);
      const calls = vi.mocked(client.operations[method]).mock.calls.length;
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await screen.findByRole('button', { name: 'Create backup' });
      expect(client.operations[method]).toHaveBeenCalledTimes(calls);
      expect(screen.queryByText('Backup created')).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Create backup' }));
      expect(await screen.findByText('Backup created')).toBeInTheDocument();
    }
  );

  it('hides a successful summary after a denied follow-up create', async () => {
    const client = makeClient();
    const { container } = renderScreen(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Create backup' }));
    await screen.findByText('Backup created');
    vi.mocked(client.operations['backup.create']).mockRejectedValueOnce(
      await coreFailure(401, 'unauthorized', POISON)
    );
    await userEvent.click(screen.getByRole('button', { name: 'Create backup' }));
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(container.innerHTML).not.toContain(BACKUP_ID);
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('button', { name: 'Create backup' });
    expect(screen.queryByText('Backup created')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Backup ID')).toHaveValue('');
  });

  it('blocks duplicate or overlapping actions while creation is pending', async () => {
    const client = makeClient();
    let resolve: (value: Awaited<ReturnType<CoreClient['operations']['backup.create']>>) => void =
      () => {};
    vi.mocked(client.operations['backup.create']).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    renderScreen(client);
    await userEvent.type(await screen.findByLabelText('Backup ID'), BACKUP_ID);
    await userEvent.click(screen.getByRole('button', { name: 'Create backup' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Creating backup');
    expect(screen.getByRole('button', { name: 'Create backup' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Verify backup' })).toBeDisabled();
    expect(screen.getByLabelText('Backup ID')).toBeDisabled();
    await act(async () =>
      resolve(RESPONSE as unknown as Awaited<ReturnType<CoreClient['operations']['backup.create']>>)
    );
    expect(await screen.findByText('Backup created')).toBeInTheDocument();
    expect(client.operations['backup.create']).toHaveBeenCalledTimes(1);
  });

  it('keeps raw denial details out of query and mutation caches', async () => {
    const client = makeClient();
    const { queryClient } = renderScreen(client);
    await screen.findByRole('button', { name: 'Create backup' });
    vi.mocked(client.operations['backup.create']).mockRejectedValueOnce(
      await coreFailure(403, 'forbidden', POISON, POISON)
    );
    await userEvent.click(screen.getByRole('button', { name: 'Create backup' }));
    await screen.findByText('Access denied');
    vi.mocked(client.operations['backup.create']).mockRejectedValueOnce(
      await coreFailure(403, 'forbidden', POISON, POISON)
    );
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Create backup' }));
    await screen.findByText('Access denied');
    expect(
      queryClient
        .getQueryCache()
        .getAll()
        .some((query) => query.state.error?.message.includes(POISON))
    ).toBe(false);
    expect(
      queryClient
        .getMutationCache()
        .getAll()
        .some((mutation) => mutation.state.error?.message.includes(POISON))
    ).toBe(false);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((query) => query.state.error)
      )
    ).not.toContain(POISON);
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state.error)
      )
    ).not.toContain(POISON);
  });

  it('leaves an unanswered backup without repeating it and starts a fresh backup on request', async () => {
    const client = makeClient();
    const create = vi.mocked(client.operations['backup.create']);
    create.mockRejectedValueOnce(new TypeError(POISON));
    const { container } = renderScreen(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Create backup' }));
    await screen.findByText(unknownOutcome.backup);
    expect(container.innerHTML).not.toContain(POISON);
    expect(JSON.stringify(readSentChanges(client))).not.toContain(POISON);
    for (const name of ['Try again', repeatLabel, lookLabel])
      expect(screen.queryByRole('button', { name })).toBeNull();
    expect(create).toHaveBeenCalledExactlyOnceWith({}, { requestId: expect.any(String) });
    const first = create.mock.calls[0]![1]?.requestId;
    await leaveChange(userEvent);
    expect(create).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole('button', { name: 'Create backup' }));
    await screen.findByText('Backup created');
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]).toEqual([{}, { requestId: expect.any(String) }]);
    expect(create.mock.calls[1]![1]?.requestId).not.toBe(first);
  });
});
