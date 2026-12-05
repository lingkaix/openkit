import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { surfaceById } from '../../app/surfaces';
import { accountChannelsKey, useAccountMutation } from '../account/session';
import { ChannelsScreen } from './ChannelsScreen';

const workspaceId = allocateEntityId('ws');
const threadId = allocateEntityId('th');
const recipientUserId = allocateEntityId('usr');

function client(operations: Partial<CoreClient['operations']> = {}) {
  return {
    auth: { email: { signOut: vi.fn().mockResolvedValue({}) } },
    core: { meta: vi.fn().mockResolvedValue({}) },
    operations: {
      'channel.discord.status': vi
        .fn()
        .mockResolvedValue({ configured: true, sendingAvailable: true, binding: null }),
      'channel.discord.pair': vi.fn().mockResolvedValue({
        challenge: 'one-use-test-challenge',
        expiresAt: Date.now() + 300_000,
      }),
      'credential.list': vi.fn().mockResolvedValue({
        canManageServerCredentials: false,
        items: [
          {
            kind: 'discord-pairing',
            id: '10000000-0000-4000-8000-000000000007',
            issuedAt: '2026-10-16T00:00:00Z',
          },
        ],
      }),
      'credential.revoke': vi.fn().mockResolvedValue({ status: 'revoked' }),
      'notification.list': vi.fn().mockResolvedValue({ items: [] }),
      'notification.send': vi.fn(),
      ...operations,
    },
  } as unknown as CoreClient;
}
function show(
  value: CoreClient,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <CoreClientProvider client={value}>
        <MemoryRouter>
          <ChannelsScreen />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
}

describe('Discord settings', () => {
  it('shows the exact private inspection command without requiring outbound sending', async () => {
    const value = client({
      'channel.discord.status': vi.fn().mockResolvedValue({
        configured: true,
        sendingAvailable: false,
        binding: { discordUserId: '123456789012345678', pairedAt: 1 },
      }),
      'notification.list': vi.fn().mockResolvedValue({
        items: [
          {
            id: '10000000-0000-4000-8000-000000000003',
            appPath: `/w/${workspaceId}/t/${threadId}?requestId=req_channels`,
            source: {
              workspaceId,
              threadId,
              requestId: 'req_channels',
              kind: 'approval-request',
            },
            recipientUserId,
            channel: null,
            status: 'queued',
            createdAt: '2026-10-16T00:00:00Z',
            attempt: null,
          },
        ],
      }),
    });
    show(value);
    await userEvent.click(await screen.findByRole('button', { name: 'Records' }));
    expect(
      screen.getByText(
        `/openkit inspect workspace:${workspaceId} thread:${threadId} request:req_channels`
      )
    ).toBeInTheDocument();
    expect(value.operations['notification.send']).not.toHaveBeenCalled();
  });

  it('removes prior-user bindings, private routes and pairing results at account transition', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 5_000 } },
    });
    const oldStatusKey = [...accountChannelsKey, 'status'];
    const oldDeliveriesKey = [...accountChannelsKey, 'deliveries'];
    queryClient.setQueryData(oldStatusKey, {
      configured: true,
      sendingAvailable: true,
      binding: { discordUserId: 'prior-account', pairedAt: 1 },
    });
    queryClient.setQueryData(oldDeliveriesKey, {
      items: [{ appPath: `/w/${workspaceId}/t/${threadId}` }],
    });
    const pairing = queryClient.getMutationCache().build(queryClient, {
      mutationKey: [...accountChannelsKey, 'pair'],
      mutationFn: async () => ({ challenge: 'prior-user-challenge' }),
    });
    await pairing.execute(undefined);
    const value = client();
    const transition = renderHook(() => useAccountMutation(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <CoreClientProvider client={value}>{children}</CoreClientProvider>
        </QueryClientProvider>
      ),
    });
    await act(async () => {
      await transition.result.current.mutateAsync({
        operation: 'signOut',
        email: '',
        password: '',
        name: '',
      });
    });
    expect(queryClient.getQueryData(oldStatusKey)).toBeUndefined();
    expect(queryClient.getQueryData(oldDeliveriesKey)).toBeUndefined();
    expect(queryClient.getMutationCache().findAll({ mutationKey: accountChannelsKey })).toEqual([]);
    transition.unmount();
    const nextUser = client();
    show(nextUser, queryClient);
    expect(await screen.findByRole('button', { name: 'Pair Discord account' })).toBeInTheDocument();
    expect(nextUser.operations['channel.discord.status']).toHaveBeenCalledOnce();
    expect(nextUser.operations['notification.list']).toHaveBeenCalledOnce();
    expect(screen.queryByText('prior-account')).not.toBeInTheDocument();
    expect(screen.queryByText('prior-user-challenge')).not.toBeInTheDocument();
  });

  it('publishes the live user settings surface and starts pairing only on an explicit action', async () => {
    const value = client();
    show(value);
    expect(surfaceById('channels')).toMatchObject({ tier: 'A', nav: 'settings-user' });
    const button = await screen.findByRole('button', { name: 'Pair Discord account' });
    expect(value.operations['channel.discord.pair']).not.toHaveBeenCalled();
    await userEvent.click(button);
    expect(
      await screen.findByText('/openkit pair challenge:one-use-test-challenge')
    ).toBeInTheDocument();
    expect(value.operations['channel.discord.pair']).toHaveBeenCalledWith({});
  });

  it('explains missing deployment configuration without offering a false connection', async () => {
    show(
      client({
        'channel.discord.status': vi
          .fn()
          .mockResolvedValue({ configured: false, sendingAvailable: false, binding: null }),
      })
    );
    expect(
      await screen.findByText('Discord is not configured on this deployment.')
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pair Discord account' })).not.toBeInTheDocument();
  });

  it('can revoke a retained binding after deployment configuration is removed', async () => {
    const value = client({
      'channel.discord.status': vi.fn().mockResolvedValue({
        configured: false,
        sendingAvailable: false,
        binding: { discordUserId: '123456789012345678', pairedAt: 1 },
      }),
    });
    show(value);
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke Discord binding' }));
    expect(value.operations['credential.revoke']).toHaveBeenCalledWith({
      kind: 'discord-pairing',
      id: '10000000-0000-4000-8000-000000000007',
    });
    expect(screen.queryByRole('button', { name: 'Pair Discord account' })).not.toBeInTheDocument();
  });

  it('requires the exact failed attempt for retry and offers no resend after an unknown outcome', async () => {
    const base = {
      source: {
        workspaceId,
        threadId,
        requestId: 'req_channels',
        kind: 'approval-request',
      },
      recipientUserId,
      channel: 'discord',
      createdAt: '2026-10-16T00:00:00Z',
      appPath: `/w/${workspaceId}/t/${threadId}?requestId=req_channels`,
    };
    const value = client({
      'channel.discord.status': vi.fn().mockResolvedValue({
        configured: true,
        sendingAvailable: true,
        binding: { discordUserId: '123456789012345678', pairedAt: 1 },
      }),
      'notification.list': vi.fn().mockResolvedValue({
        items: [
          {
            ...base,
            id: '10000000-0000-4000-8000-000000000001',
            status: 'failed-no-send',
            attempt: { id: 7 },
          },
          {
            ...base,
            id: '10000000-0000-4000-8000-000000000002',
            status: 'delivery-unknown',
            attempt: { id: 8 },
          },
        ],
      }),
      'notification.send': vi.fn().mockResolvedValue({ ...base, status: 'sent' }),
    });
    show(value);
    await userEvent.click(await screen.findByRole('button', { name: 'Records' }));
    expect(screen.getByText('Delivery unknown')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Retry send' })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Retry send' }));
    await waitFor(() =>
      expect(value.operations['notification.send']).toHaveBeenCalledWith({
        deliveryId: '10000000-0000-4000-8000-000000000001',
        expectedAttemptId: 7,
      })
    );
    expect(screen.getAllByRole('link', { name: 'Inspect request' })).toHaveLength(2);
  });

  it('loads the next notification page only when the server returns a cursor', async () => {
    const base = {
      source: {
        workspaceId,
        threadId,
        requestId: 'req_channels',
        kind: 'approval-request' as const,
      },
      recipientUserId,
      channel: 'discord' as const,
      createdAt: '2026-10-16T00:00:00Z',
      appPath: `/w/${workspaceId}/t/${threadId}?requestId=req_channels`,
      attempt: null,
    };
    const list = vi.fn(async (input: { limit?: number; cursor?: string }) =>
      input.cursor === 'cursor-2'
        ? {
            items: [
              {
                ...base,
                id: '10000000-0000-4000-8000-000000000002',
                status: 'failed-no-send' as const,
                createdAt: '2026-10-16T01:00:00Z',
              },
            ],
            nextCursor: null,
          }
        : {
            items: [
              {
                ...base,
                id: '10000000-0000-4000-8000-000000000001',
                status: 'queued' as const,
              },
            ],
            nextCursor: 'cursor-2',
          }
    );
    show(client({ 'notification.list': list }));
    expect(await screen.findByText(/A delivery needs a decision/)).toBeInTheDocument();
    expect(screen.queryByText(/A delivery failed/)).not.toBeInTheDocument();
    expect(list).toHaveBeenCalledWith({ limit: 50 });
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText(/A delivery failed/)).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith({ limit: 50, cursor: 'cursor-2' });
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });
});

describe('Discord settings observation freshness', () => {
  it('keeps retained settings marked with the original fetch time after failure, then hides them on denial', async () => {
    const value = client();
    const status = vi.mocked(value.operations['channel.discord.status']);
    const { container } = show(value);
    await screen.findByText('Pairing permits attention links', { exact: false });
    const first = container.querySelector('time')?.getAttribute('dateTime');
    expect(first).toBeTruthy();
    expect(screen.getByText('Fresh')).toBeInTheDocument();

    status.mockRejectedValueOnce(new ApiCallError(500, 'private'));
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(
      await screen.findByText('Could not refresh your Discord settings.', { exact: false })
    ).toBeInTheDocument();
    expect(
      screen.getByText('Pairing permits attention links', { exact: false })
    ).toBeInTheDocument();
    expect(screen.getByText('Retained')).toBeInTheDocument();
    expect(screen.queryByText('Fresh')).not.toBeInTheDocument();
    expect(container.querySelector('time')?.getAttribute('dateTime')).toBe(first);

    status.mockRejectedValueOnce(new ApiCallError(403, 'denied'));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(
      screen.queryByText('Pairing permits attention links', { exact: false })
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Retained')).not.toBeInTheDocument();
    expect(screen.queryByText('Fresh')).not.toBeInTheDocument();
  });
  it('hides retained Discord status after pair denial', async () => {
    const user = userEvent.setup();
    const pair = vi.fn().mockRejectedValue(new ApiCallError(403, 'private pair denial'));
    const status = vi
      .fn()
      .mockResolvedValueOnce({ configured: true, sendingAvailable: true, binding: null })
      .mockRejectedValueOnce(new ApiCallError(403, 'private pair denial'))
      .mockResolvedValue({ configured: true, sendingAvailable: true, binding: null });
    show(client({ 'channel.discord.pair': pair, 'channel.discord.status': status }));
    expect(
      await screen.findByText('Pairing permits attention links', { exact: false })
    ).toBeInTheDocument();
    expect(screen.getByText('Fresh')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Pair Discord account' }));
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(
      screen.queryByText('Pairing permits attention links', { exact: false })
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Fresh')).not.toBeInTheDocument();
    expect(screen.queryByText('Retained')).not.toBeInTheDocument();
    expect(screen.queryByText(/private pair denial/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByText('Pairing permits attention links', { exact: false })
    ).toBeInTheDocument();
    expect(screen.getByText('Fresh')).toBeInTheDocument();
    expect(screen.queryByText('Access denied')).not.toBeInTheDocument();
  });
});
