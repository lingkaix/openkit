import {
  ProviderSubscriptionAccountSchema,
  ProviderSubscriptionAccountsResponseSchema,
} from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readSentChanges } from '../../app/sent-change';
import { deferred } from '../../test/deferred';
import { deniedCommands } from '../../test/observed-commands';
import { coreFailure } from '../../test/operation-failure';
import {
  failedResultRead,
  leaveChange,
  leaveLabel,
  lookAgain,
  lookLabel,
  repeatChange,
  repeatLabel,
  retryResultRead,
  unknownOutcome,
} from '../../test/sent-change';
import {
  API_KEY,
  baseSet,
  CODEX_ACCOUNT,
  CODEX_QUOTA,
  configApplyResult,
  configRead,
  DIAGNOSTICS,
  defaultProviderRead,
  LOGGED_IN_ACCOUNT,
  makeClient,
  makeConnectedClient,
  makeRevision,
  PENDING_ACCOUNT,
  PROVIDERS,
  REFRESHED_AT,
  REV_1,
  REV_2,
  REV_GATEWAY,
  REV_PROVIDER,
  TARGET_GEN,
  TIMESTAMP,
  withGateway,
  XAI_QUOTA,
} from './__fixtures__/provider-test-support';
import type { ConfigEntityKey } from './config-draft';
import { settingsKeys } from './data';
import { renderScreen } from './gateway-test-support';

/** Quota display fixtures use a locally logged-in account on both list and detail reads. */
function observationState(root: HTMLElement, label: string) {
  const node = within(root)
    .getByText(new RegExp(`^${label}`))
    .closest('[data-observed-state]');
  expect(node).not.toBeNull();
  return node as HTMLElement;
}

beforeEach(() => {
  localStorage.clear();
});

describe('Gateway deployment-admin workflow', () => {
  it('shows the returned login code while a subsequent status observation is pending', async () => {
    let finish!: (value: typeof PENDING_ACCOUNT) => void;
    const status = vi
      .fn()
      .mockResolvedValueOnce(CODEX_ACCOUNT)
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      );
    const client = makeClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(({ subscriptionProviderId }: { subscriptionProviderId: string }) =>
            Promise.resolve({
              accounts: subscriptionProviderId === 'openai-codex' ? [CODEX_ACCOUNT] : [],
            })
          ),
        'provider-subscription.account-status': status,
      },
    });
    const { queryClient } = renderScreen(client);
    const card = await screen.findByRole('region', { name: 'OpenAI Codex' });
    await userEvent.click(within(card).getByRole('button', { name: 'Start login' }));
    expect(await screen.findByText('ABCD-EFGH')).toBeInTheDocument();
    // A fresh status read can finish later; the current mutation still owns its immediate code.
    act(() => {
      void queryClient.refetchQueries({
        queryKey: [...settingsKeys.aiInterface, 'status', 'openai-codex', 'primary'],
        exact: true,
      });
    });
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(screen.getByText('ABCD-EFGH')).toBeInTheDocument();
    await act(async () => {
      finish(PENDING_ACCOUNT);
    });
  });

  it('does not restore an old device-login response into a replacement account status cache', async () => {
    let finish!: (value: typeof PENDING_ACCOUNT) => void;
    const client = makeClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(({ subscriptionProviderId }: { subscriptionProviderId: string }) =>
            Promise.resolve({
              accounts: subscriptionProviderId === 'openai-codex' ? [CODEX_ACCOUNT] : [],
            })
          ),
        'provider-subscription.login-start': vi.fn().mockImplementation(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            })
        ),
      },
    });
    const { unmount, queryClient } = renderScreen(client);
    const card = await screen.findByRole('region', { name: 'OpenAI Codex' });
    await userEvent.click(within(card).getByRole('button', { name: 'Start login' }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));

    unmount();
    queryClient.removeQueries({ queryKey: ['settings'] });
    const key = [...settingsKeys.aiInterface, 'status', 'openai-codex', 'primary'];
    queryClient.setQueryData(key, structuredClone(LOGGED_IN_ACCOUNT));
    await act(async () => {
      finish(PENDING_ACCOUNT);
    });
    await waitFor(() =>
      expect(readSentChanges(client)).toContainEqual(
        expect.objectContaining({
          operation: 'provider-subscription.login-start',
          phase: 'confirmed',
        })
      )
    );
    expect(queryClient.getQueryData(key)).toEqual(LOGGED_IN_ACCOUNT);
  });

  describe.each(['openai-codex', 'xai'] as const)('%s inference observations', (providerId) => {
    const accessAt = '2026-10-02T01:00:00.000Z';
    const exhaustedAt = '2026-10-02T02:00:00.000Z';
    const quotaResponse = providerId === 'xai' ? XAI_QUOTA : CODEX_QUOTA;
    const quotaLabel =
      providerId === 'xai' ? 'Included 87.5% remaining' : 'Primary 59.6% remaining';
    const providerName = providerId === 'xai' ? 'xAI' : 'OpenAI Codex';

    it.each([
      { state: 'access rejection alone', access: true, exhausted: false },
      { state: 'quota exhaustion alone', access: false, exhausted: true },
      { state: 'both parts', access: true, exhausted: true },
      { state: 'absence', access: false, exhausted: false },
    ])(
      'shows $state beside unchanged live quota without requesting it',
      async ({ access, exhausted }) => {
        const user = userEvent.setup();
        const account = ProviderSubscriptionAccountSchema.parse({
          ...LOGGED_IN_ACCOUNT,
          subscriptionProviderId: providerId,
          ...(access || exhausted
            ? {
                inferenceObservation: {
                  ...(access ? { accessRejected: { observedAt: accessAt } } : {}),
                  ...(exhausted ? { quotaExhausted: { observedAt: exhaustedAt } } : {}),
                },
              }
            : {}),
        });
        const getAccountQuota = vi.fn().mockResolvedValue(quotaResponse);
        const client = makeClient({
          operations: {
            'provider-subscription.account-list': vi
              .fn()
              .mockImplementation(
                ({ subscriptionProviderId: id }: { subscriptionProviderId: string }) =>
                  Promise.resolve(
                    ProviderSubscriptionAccountsResponseSchema.parse({
                      accounts: id === providerId ? [account] : [],
                    })
                  )
              ),
            'provider-subscription.account-status': vi.fn().mockResolvedValue(account),
            'provider-subscription.account-quota': getAccountQuota,
            'provider-subscription.login-start': vi.fn().mockResolvedValue(
              ProviderSubscriptionAccountSchema.parse({
                ...PENDING_ACCOUNT,
                subscriptionProviderId: providerId,
              })
            ),
          },
        });
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        // Reuse a supplied live quota response to isolate rendering from the existing page-load read.
        queryClient.setQueryData(
          [...settingsKeys.aiInterface, 'quota', providerId, 'primary'],
          quotaResponse
        );
        renderScreen(client, queryClient);
        const card = await screen.findByRole('region', { name: providerName });
        await waitFor(() =>
          expect(client.operations['provider-subscription.account-status']).toHaveBeenCalled()
        );
        expect(within(card).getByText(quotaLabel)).toBeInTheDocument();
        expect(card.querySelector(`time[datetime="${TIMESTAMP}"]`)).toBeInTheDocument();
        if (access)
          expect(within(card).queryByText('Inference access rejected')).toBeInTheDocument();
        else expect(within(card).queryByText('Inference access rejected')).not.toBeInTheDocument();
        if (exhausted)
          expect(within(card).queryByText('Inference quota exhausted')).toBeInTheDocument();
        else expect(within(card).queryByText('Inference quota exhausted')).not.toBeInTheDocument();
        if (access) expect(card.querySelector(`time[datetime="${accessAt}"]`)).toBeInTheDocument();
        else expect(card.querySelector(`time[datetime="${accessAt}"]`)).not.toBeInTheDocument();
        if (exhausted)
          expect(card.querySelector(`time[datetime="${exhaustedAt}"]`)).toBeInTheDocument();
        else expect(card.querySelector(`time[datetime="${exhaustedAt}"]`)).not.toBeInTheDocument();
        if (access)
          expect(within(card).queryByRole('button', { name: 'Sign in again' })).toBeInTheDocument();
        else
          expect(
            within(card).queryByRole('button', { name: 'Sign in again' })
          ).not.toBeInTheDocument();
        expect(getAccountQuota).not.toHaveBeenCalled();
        expect(client.operations['provider-subscription.account-logout']).not.toHaveBeenCalled();
        expect(client.operations['config.apply']).not.toHaveBeenCalled();
        await user.click(screen.getByRole('button', { name: 'Refresh status' }));
        await waitFor(() =>
          expect(client.operations['provider-subscription.account-list']).toHaveBeenCalledTimes(4)
        );
        expect(getAccountQuota).not.toHaveBeenCalled();
        if (access) {
          expect(
            within(card).getByText(/Inference was rejected for the current credential/)
          ).toBeInTheDocument();
          await user.click(within(card).getByRole('button', { name: 'Sign in again' }));
          expect(
            client.operations['provider-subscription.login-start']
          ).toHaveBeenCalledExactlyOnceWith(
            {
              subscriptionProviderId: providerId,
              accountSlotId: 'primary',
              ...{ mode: 'device_code' },
            },
            { requestId: expect.any(String) }
          );
          expect(getAccountQuota).not.toHaveBeenCalled();
        } else {
          expect(client.operations['provider-subscription.login-start']).not.toHaveBeenCalled();
        }
        if (exhausted) {
          await user.click(within(card).getByRole('button', { name: 'Refresh quota' }));
          await waitFor(() =>
            expect(getAccountQuota).toHaveBeenCalledExactlyOnceWith({
              subscriptionProviderId: providerId,
              accountSlotId: 'primary',
            })
          );
          expect(within(card).getByText(quotaLabel)).toBeInTheDocument();
        }
      }
    );

    it('projects list observations, replaces them from detail and honors owner-cleared absence', async () => {
      const user = userEvent.setup();
      const account = ProviderSubscriptionAccountSchema.parse({
        ...LOGGED_IN_ACCOUNT,
        subscriptionProviderId: providerId,
        inferenceObservation: { accessRejected: { observedAt: accessAt } },
      });
      const detail = ProviderSubscriptionAccountSchema.parse({
        ...account,
        inferenceObservation: { quotaExhausted: { observedAt: exhaustedAt } },
      });
      const cleared = ProviderSubscriptionAccountSchema.parse({
        ...LOGGED_IN_ACCOUNT,
        subscriptionProviderId: providerId,
      });
      let resolveDetail!: (value: typeof detail) => void;
      const getAccountStatus = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<typeof detail>((resolve) => {
              resolveDetail = resolve;
            })
        )
        .mockResolvedValue(cleared);
      const getAccountQuota = vi.fn();
      const client = makeClient({
        operations: {
          'provider-subscription.account-list': vi
            .fn()
            .mockImplementation(
              ({ subscriptionProviderId: id }: { subscriptionProviderId: string }) =>
                Promise.resolve(
                  ProviderSubscriptionAccountsResponseSchema.parse({
                    accounts: id === providerId ? [account] : [],
                  })
                )
            ),
          'provider-subscription.account-status': getAccountStatus,
          'provider-subscription.account-quota': getAccountQuota,
        },
      });
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      queryClient.setQueryData([...settingsKeys.aiInterface, 'quota', providerId, 'primary'], {
        subscriptionProviderId: providerId,
        accountSlotId: 'primary',
        availability: 'temporarily_unavailable',
        observedAt: TIMESTAMP,
      });
      renderScreen(client, queryClient);
      const card = await screen.findByRole('region', { name: providerName });
      expect(within(card).getByText('Inference access rejected')).toBeInTheDocument();
      expect(within(card).getByRole('button', { name: 'Sign in again' })).toBeInTheDocument();
      resolveDetail(detail);
      await waitFor(() =>
        expect(within(card).getByText('Inference quota exhausted')).toBeInTheDocument()
      );
      expect(within(card).queryByText('Inference access rejected')).not.toBeInTheDocument();
      expect(within(card).queryByRole('button', { name: 'Sign in again' })).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Refresh status' }));
      await waitFor(() =>
        expect(within(card).queryByText('Inference quota exhausted')).not.toBeInTheDocument()
      );
      expect(within(card).queryByText('Inference access rejected')).not.toBeInTheDocument();
      expect(within(card).getByText('Login saved')).toBeInTheDocument();
      expect(within(card).queryByText('Connected')).not.toBeInTheDocument();
      expect(within(card).queryByRole('meter')).not.toBeInTheDocument();
      expect(getAccountQuota).not.toHaveBeenCalled();
    });
  });

  it('offers pair-scoped re-login when Codex rejects a saved login', async () => {
    const user = userEvent.setup();
    const startAccountLogin = vi.fn().mockResolvedValue(PENDING_ACCOUNT);
    const client = makeClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts: providerId === 'openai-codex' ? [LOGGED_IN_ACCOUNT] : [],
              })
          ),
        'provider-subscription.account-status': vi.fn().mockResolvedValue(LOGGED_IN_ACCOUNT),
        'provider-subscription.account-quota': vi.fn().mockResolvedValue({
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'primary',
          availability: 'authentication_required',
          observedAt: TIMESTAMP,
        }),
        'provider-subscription.login-start': startAccountLogin,
      },
    });
    renderScreen(client);
    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    expect(within(codex).getByText('Access rejected')).toBeInTheDocument();
    expect(within(codex).getByText(/login may still be refreshable/)).toBeInTheDocument();
    expect(within(codex).queryByText('Connected')).not.toBeInTheDocument();
    expect(within(codex).queryByRole('meter')).not.toBeInTheDocument();
    expect(within(codex).getByText(/Last checked/)).toBeInTheDocument();
    await user.click(within(codex).getByRole('button', { name: 'Sign in again' }));
    expect(startAccountLogin).toHaveBeenCalledExactlyOnceWith(
      {
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
        ...{
          mode: 'device_code',
        },
      },
      { requestId: expect.any(String) }
    );
  });

  it('keeps a temporary Codex quota failure separate from rejected authentication', async () => {
    const client = makeClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts: providerId === 'openai-codex' ? [LOGGED_IN_ACCOUNT] : [],
              })
          ),
        'provider-subscription.account-status': vi.fn().mockResolvedValue(LOGGED_IN_ACCOUNT),
        'provider-subscription.account-quota': vi.fn().mockResolvedValue({
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'primary',
          availability: 'temporarily_unavailable',
          observedAt: TIMESTAMP,
        }),
      },
    });
    renderScreen(client);
    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    expect(within(codex).getByText('Login saved')).toBeInTheDocument();
    expect(within(codex).getByText('Quota query failed')).toBeInTheDocument();
    expect(within(codex).queryByText('Access rejected')).not.toBeInTheDocument();
    expect(within(codex).queryByRole('button', { name: 'Sign in again' })).not.toBeInTheDocument();
  });

  it.each([
    { seconds: 18_000, label: '5-hour' },
    { seconds: 604_800, label: 'Weekly' },
    { seconds: 900, label: '15-minute' },
    { seconds: 937, label: '937-second' },
    { seconds: undefined, label: 'Primary' },
  ])('labels Codex with only the supplied duration ($label)', async ({ seconds, label }) => {
    const client = makeConnectedClient({
      operations: {
        'provider-subscription.account-quota': vi.fn().mockResolvedValue({
          ...CODEX_QUOTA,
          windows: [
            {
              ...CODEX_QUOTA.windows[0],
              ...(seconds === undefined ? {} : { limitWindowSeconds: seconds }),
            },
            CODEX_QUOTA.windows[1],
          ],
        }),
      },
    });
    renderScreen(client);
    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    expect(within(codex).getByText(`${label} 59.6% remaining`)).toBeInTheDocument();
    expect(
      within(codex).getByRole('meter', { name: `${label} remaining 59.6%` })
    ).toBeInTheDocument();
    expect(within(codex).getByText('Secondary 0.4% remaining')).toBeInTheDocument();
    expect(within(codex).getByText('Resets').querySelector('time')).toHaveAttribute(
      'datetime',
      TIMESTAMP
    );
  });

  it('shows one percentage per quota window for Codex and xAI', async () => {
    const client = makeConnectedClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts: [{ ...LOGGED_IN_ACCOUNT, subscriptionProviderId: providerId }],
              })
          ),
      },
    });
    renderScreen(client);
    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    const xai = screen.getByRole('region', { name: 'xAI' });
    expect(within(codex).getByText('Primary 59.6% remaining')).toBeInTheDocument();
    expect(within(codex).queryByText('40.4% used')).not.toBeInTheDocument();
    expect(within(xai).getByText('Included 87.5% remaining')).toBeInTheDocument();
    expect(within(xai).queryByText('12.5% used')).not.toBeInTheDocument();
  });

  it('keeps account management available when one quota read fails without an observation', async () => {
    const user = userEvent.setup();
    const client = makeConnectedClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts: [{ ...LOGGED_IN_ACCOUNT, subscriptionProviderId: providerId }],
              })
          ),
        'provider-subscription.account-quota': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              providerId === 'xai'
                ? Promise.reject(new ApiCallError(500, 'private-quota-error-canary'))
                : Promise.resolve(CODEX_QUOTA)
          ),
      },
    });
    renderScreen(client);
    const xai = await screen.findByRole('region', { name: 'xAI' });
    expect(within(xai).getByText('Quota query failed')).toBeInTheDocument();
    expect(within(xai).queryByRole('time')).not.toBeInTheDocument();
    expect(screen.getByRole('meter', { name: 'Primary remaining 59.6%' })).toBeInTheDocument();
    expect(screen.queryByText(/private-quota-error-canary/)).not.toBeInTheDocument();
    await user.click(within(xai).getByText('Account settings'));
    expect(within(xai).getByRole('button', { name: 'Rename account' })).toBeEnabled();
  });

  it.each([401, 403])('keeps quota HTTP %s access denial global', async (status) => {
    renderScreen(
      makeClient({
        operations: {
          'provider-subscription.account-quota': vi
            .fn()
            .mockRejectedValue(new ApiCallError(status, 'private-denial')),
        },
      })
    );
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByText('Account settings')).not.toBeInTheDocument();
    expect(screen.queryByText(/private-denial/)).not.toBeInTheDocument();
  });

  it.each([401, 403])('closes account controls after a refresh returns HTTP %s', async (status) => {
    const user = userEvent.setup();
    const getAccountQuota = vi
      .fn()
      .mockResolvedValueOnce(CODEX_QUOTA)
      .mockRejectedValue(new ApiCallError(status, 'private-denial'));
    renderScreen(
      makeClient({ operations: { 'provider-subscription.account-quota': getAccountQuota } })
    );
    await user.click(await screen.findByRole('button', { name: 'Refresh quota' }));
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByText('Account settings')).not.toBeInTheDocument();
    getAccountQuota.mockResolvedValue(CODEX_QUOTA);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Account settings')).toBeInTheDocument();
  });

  it.each([401, 403])(
    'closes account controls after a login-status refresh returns HTTP %s',
    async (status) => {
      const user = userEvent.setup();
      const getAccountStatus = vi
        .fn()
        .mockResolvedValueOnce(CODEX_ACCOUNT)
        .mockRejectedValue(new ApiCallError(status, 'private-status-denial'));
      renderScreen(
        makeClient({ operations: { 'provider-subscription.account-status': getAccountStatus } })
      );
      const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
      await within(codex).findByRole('time');
      expect(within(codex).getByText('Account settings')).toBeInTheDocument();
      await user.click(within(codex).getByRole('button', { name: 'Refresh quota' }));
      expect(await screen.findByText('Access denied')).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'OpenAI Codex' })).not.toBeInTheDocument();
      expect(screen.queryByText('Account settings')).not.toBeInTheDocument();
      expect(screen.queryByText(/private-status-denial/)).not.toBeInTheDocument();
    }
  );

  it.each([401, 403])(
    'withholds account slot evidence when the initial login-status read returns HTTP %s',
    async (status) => {
      renderScreen(
        makeClient({
          operations: {
            'provider-subscription.account-status': vi
              .fn()
              .mockRejectedValue(new ApiCallError(status, 'private-status-denial')),
          },
        })
      );
      const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
      expect(await within(codex).findByText(/Access denied: login status/)).toBeInTheDocument();
      expect(within(codex).queryByText('Codex primary')).not.toBeInTheDocument();
      expect(within(codex).queryByText('Account settings')).not.toBeInTheDocument();
      expect(within(codex).queryByRole('button', { name: 'Start login' })).not.toBeInTheDocument();
      expect(within(codex).queryByText('Fresh')).not.toBeInTheDocument();
      expect(within(codex).queryByText('Retained')).not.toBeInTheDocument();
      expect(screen.queryByText(/private-status-denial/)).not.toBeInTheDocument();
    }
  );

  it.each([401, 403])(
    'closes account controls when a pending-login status read returns HTTP %s',
    async (status) => {
      const user = userEvent.setup();
      const getAccountStatus = vi
        .fn()
        .mockResolvedValueOnce(CODEX_ACCOUNT)
        .mockRejectedValueOnce(new ApiCallError(status, 'private-status-denial'))
        .mockResolvedValue(CODEX_ACCOUNT);
      const client = makeClient({
        operations: { 'provider-subscription.account-status': getAccountStatus },
      });
      renderScreen(client);
      const card = await screen.findByRole('region', { name: 'OpenAI Codex' });
      await user.click(within(card).getByRole('button', { name: 'Start login' }));
      expect(await screen.findByText('Access denied')).toBeInTheDocument();
      expect(getAccountStatus.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(screen.queryByRole('region', { name: 'OpenAI Codex' })).not.toBeInTheDocument();
      expect(screen.queryByText('Account settings')).not.toBeInTheDocument();
      expect(screen.queryByText(/private-status-denial/)).not.toBeInTheDocument();
    }
  );

  it('shows access denied with retry and never asks for a server-admin token', async () => {
    const user = userEvent.setup();
    const listProviders = vi.fn().mockRejectedValue(
      new ApiCallError(403, 'Current deployment administrator authority is required.', {
        code: 'deployment_admin_required',
      })
    );
    const client = makeClient({ listProviders });
    renderScreen(client);

    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByLabelText('Server admin token')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(listProviders).toHaveBeenCalledTimes(2));
  });

  it('creates, renames, and deletes a provider-subscription slot', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    renderScreen(client);

    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    await user.click(within(codex).getByText('Add account slot'));
    await user.type(within(codex).getByLabelText('Account slot id'), 'secondary');
    await user.type(within(codex).getByLabelText('Display name'), 'Codex secondary');
    await waitFor(() =>
      expect(within(codex).getByRole('button', { name: 'Create account slot' })).toBeEnabled()
    );
    await user.click(within(codex).getByRole('button', { name: 'Create account slot' }));

    await waitFor(() =>
      expect(client.operations['provider-subscription.account-create']).toHaveBeenCalledWith(
        {
          expectedReadSet: baseSet(null),
          subscriptionProviderId: 'openai-codex',
          ...{
            accountSlotId: 'secondary',
            displayName: 'Codex secondary',
          },
        },
        { requestId: expect.any(String) }
      )
    );

    await user.click(within(codex).getByText('Account settings'));
    const rename = within(codex).getByLabelText('Account display name');
    await user.clear(rename);
    await user.type(rename, 'Renamed Codex');
    await user.click(within(codex).getByRole('button', { name: 'Rename account' }));
    await waitFor(() =>
      expect(client.operations['provider-subscription.account-update']).toHaveBeenCalledWith(
        {
          expectedReadSet: baseSet(REV_1),
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'primary',
          ...{ displayName: 'Renamed Codex' },
        },
        { requestId: expect.any(String) }
      )
    );

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await user.click(within(codex).getByRole('button', { name: 'Remove account' }));
    await waitFor(() =>
      expect(client.operations['provider-subscription.account-delete']).toHaveBeenCalledWith(
        {
          expectedReadSet: baseSet(REV_1),
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'primary',
        },
        { requestId: expect.any(String) }
      )
    );
  });

  async function openAccountName() {
    const user = userEvent.setup();
    const pair = { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' };
    const updated = {
      ...LOGGED_IN_ACCOUNT,
      displayName: 'Renamed elsewhere',
      readSet: baseSet(REV_2),
    };
    const status = vi.fn().mockResolvedValue(LOGGED_IN_ACCOUNT);
    const submit = vi.fn();
    const client = makeConnectedClient({
      operations: {
        'provider-subscription.account-status': status,
        'provider-subscription.account-update': submit,
      },
    });
    const { queryClient } = renderScreen(client);
    const card = within(await screen.findByRole('region', { name: 'OpenAI Codex' }));
    await user.click(card.getByText('Account settings'));
    const name = card.getByLabelText('Account display name');
    await waitFor(() => expect(name).toHaveValue('Codex primary'));
    await user.clear(name);
    await user.type(name, 'My draft');
    return { user, pair, updated, status, submit, queryClient, card, name };
  }

  it('asks before renaming an account that changed while the name was typed', async () => {
    const { user, pair, updated, status, submit, queryClient, card, name } =
      await openAccountName();
    status.mockResolvedValue(updated);
    act(() => {
      queryClient.setQueryData(
        [...settingsKeys.aiInterface, 'status', pair.subscriptionProviderId, pair.accountSlotId],
        updated
      );
    });
    await user.type(name, ' name');
    expect(name).toHaveValue('My draft name');
    expect(card.getByRole('button', { name: 'Rename account' })).toBeDisabled();
    expect(submit).not.toHaveBeenCalled();
    const choice = within(await card.findByRole('region', { name: 'Review account name' }));
    expect(choice.getByText('Renamed elsewhere')).toBeVisible();
    expect(choice.getByText('My draft name')).toBeVisible();
    const renamed = {
      ...updated,
      displayName: 'My draft name',
      readSet: baseSet(`sha256:${'5'.repeat(64)}`),
    };
    submit.mockResolvedValue(renamed);
    await user.click(choice.getByRole('button', { name: 'Keep my draft on newer version' }));
    expect(submit).not.toHaveBeenCalled();
    await user.click(card.getByRole('button', { name: 'Rename account' }));
    await waitFor(() =>
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        { ...pair, expectedReadSet: baseSet(REV_2), displayName: 'My draft name' },
        { requestId: expect.any(String) }
      )
    );
  });

  it('keeps the typed name when a rename is refused because the account changed', async () => {
    const { user, pair, updated, status, submit, card, name } = await openAccountName();
    const serverText = 'Review the account again.';
    submit.mockRejectedValue(await coreFailure(409, 'config_revision_conflict', serverText));
    await user.type(name, ' name');
    status.mockClear().mockResolvedValue(updated);
    await user.click(card.getByRole('button', { name: 'Rename account' }));
    expect(
      await card.findByText('This account changed. Review its current settings.')
    ).toBeVisible();
    expect(document.body).not.toHaveTextContent(serverText);
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      { ...pair, expectedReadSet: baseSet(REV_1), displayName: 'My draft name' },
      { requestId: expect.any(String) }
    );
    const choice = within(await card.findByRole('region', { name: 'Review account name' }));
    expect(await choice.findByText('Renamed elsewhere')).toBeVisible();
    expect(choice.getByText('My draft name')).toBeVisible();
    expect(status).toHaveBeenCalledWith(pair);
    expect(name).toHaveValue('My draft name');
    status.mockClear();
    await user.click(card.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(status).toHaveBeenCalledWith(pair));
    expect(name).toHaveValue('My draft name');
    expect(submit).toHaveBeenCalledOnce();
    await user.click(card.getByRole('button', { name: 'Use newer version' }));
    await waitFor(() => expect(name).toHaveValue('Renamed elsewhere'));
    expect(submit).toHaveBeenCalledOnce();
  });

  it.each(['delete', 'settings'] as const)(
    'keeps the reviewed account through %s and refreshes on conflict without another write',
    async (action) => {
      const user = userEvent.setup();
      const pair = { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' };
      const updated = {
        ...LOGGED_IN_ACCOUNT,
        displayName: 'Renamed elsewhere',
        readSet: baseSet(REV_2),
      };
      const status = vi.fn().mockResolvedValue(LOGGED_IN_ACCOUNT);
      const serverText = 'Review the account again.';
      const submit = vi
        .fn()
        .mockRejectedValue(await coreFailure(409, 'config_revision_conflict', serverText));
      const client = makeConnectedClient({
        operations: {
          'provider-subscription.account-status': status,
          'provider-subscription.account-delete': submit,
          'provider-subscription.codex-settings': submit,
        },
      });
      const { queryClient } = renderScreen(client);
      const card = within(await screen.findByRole('region', { name: 'OpenAI Codex' }));
      await user.click(card.getByText('Account settings'));
      const name = card.getByLabelText('Account display name');
      await waitFor(() => expect(name).toHaveValue('Codex primary'));
      const key = [
        ...settingsKeys.aiInterface,
        'status',
        pair.subscriptionProviderId,
        pair.accountSlotId,
      ];
      const review = { ...pair, expectedReadSet: baseSet(REV_1) };
      const retry = async () => user.click(await card.findByRole('button', { name: 'Try again' }));
      if (action === 'delete') {
        vi.spyOn(window, 'confirm').mockImplementation(() => {
          queryClient.setQueryData(key, updated);
          return true;
        });
        await user.click(card.getByRole('button', { name: 'Remove account' }));
        expect(submit).toHaveBeenCalledExactlyOnceWith(review, { requestId: expect.any(String) });
      } else {
        const change = { ...review, settings: { codexUseCredits: true } };
        await user.click(card.getByRole('switch', { name: 'Use credits' }));
        expect(submit).toHaveBeenCalledExactlyOnceWith(change, { requestId: expect.any(String) });
        act(() => {
          queryClient.setQueryData(key, updated);
        });
        await waitFor(() => expect(name).toHaveValue(updated.displayName));
      }
      expect(
        await card.findByText('This account changed. Review its current settings.')
      ).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent(serverText);
      status.mockClear().mockResolvedValue(updated);
      await retry();
      await waitFor(() => expect(status).toHaveBeenCalledExactlyOnceWith(pair));
      await waitFor(() => expect(name).toHaveValue(updated.displayName));
      expect(card.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
      expect(submit).toHaveBeenCalledOnce();
    }
  );

  it('starts device-code login, shows the verification URL and user code, polls status, and can cancel', async () => {
    const user = userEvent.setup();
    const getAccountStatus = vi
      .fn()
      .mockResolvedValueOnce(CODEX_ACCOUNT)
      .mockResolvedValue(PENDING_ACCOUNT);
    const client = makeClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts: providerId === 'openai-codex' ? [CODEX_ACCOUNT] : [],
              })
          ),
        'provider-subscription.account-status': getAccountStatus,
        'provider-subscription.login-start': vi.fn().mockResolvedValue(PENDING_ACCOUNT),
      },
    });
    renderScreen(client);

    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    await user.click(within(codex).getByRole('button', { name: 'Start login' }));

    expect(await screen.findByText('ABCD-EFGH')).toBeInTheDocument();
    const verification = screen.getByRole('link', { name: 'https://example.com/device' });
    expect(verification).toHaveAttribute('href', 'https://example.com/device');
    expect(client.operations['provider-subscription.login-start']).toHaveBeenCalledWith(
      {
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
        ...{ mode: 'device_code' },
      },
      { requestId: expect.any(String) }
    );

    await waitFor(() => expect(getAccountStatus).toHaveBeenCalled(), { timeout: 4000 });
    expect(getAccountStatus).toHaveBeenCalledWith({
      subscriptionProviderId: 'openai-codex',
      accountSlotId: 'primary',
    });

    await user.click(within(codex).getByRole('button', { name: 'Cancel login' }));
    await waitFor(() =>
      expect(client.operations['provider-subscription.login-cancel']).toHaveBeenCalledWith(
        {
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'primary',
          ...{ interactionId: 'interaction-pending' },
        },
        { requestId: expect.any(String) }
      )
    );
  });

  it('holds login after a confirmed cancellation until a newer status read succeeds', async () => {
    const user = userEvent.setup();
    const poll = deferred<typeof PENDING_ACCOUNT>();
    const fresh = deferred<typeof CODEX_ACCOUNT>();
    const other = {
      ...CODEX_ACCOUNT,
      subscriptionProviderId: 'xai',
      displayName: 'xAI primary',
      boundProviderIds: [],
    };
    const cancelled = deferred<typeof CODEX_ACCOUNT>();
    const cancel = vi.fn().mockReturnValue(cancelled.promise);
    const status = vi
      .fn()
      .mockResolvedValueOnce(PENDING_ACCOUNT)
      .mockReturnValueOnce(poll.promise)
      .mockReturnValue(fresh.promise);
    const client = makeClient({
      operations: {
        'provider-subscription.login-cancel': cancel,
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            async ({ subscriptionProviderId }: { subscriptionProviderId: string }) => ({
              accounts: subscriptionProviderId === 'openai-codex' ? [PENDING_ACCOUNT] : [other],
            })
          ),
        'provider-subscription.account-status': vi
          .fn()
          .mockImplementation(({ subscriptionProviderId }: { subscriptionProviderId: string }) =>
            subscriptionProviderId === 'openai-codex' ? status() : Promise.resolve(other)
          ),
      },
    });
    renderScreen(client);
    const codex = within(await screen.findByRole('region', { name: 'OpenAI Codex' }));
    const sibling = within(await screen.findByRole('region', { name: 'xAI' }));
    function expectHeld() {
      for (const action of codex.queryAllByRole('button', { name: /^(Start|Cancel) login$/ })) {
        expect(action).toBeDisabled();
      }
      expect(sibling.getByRole('button', { name: 'Start login' })).toBeEnabled();
    }
    await codex.findByText('ABCD-EFGH');
    await waitFor(() => expect(status.mock.calls.length).toBeGreaterThan(1), { timeout: 4000 });
    await user.click(codex.getByRole('button', { name: 'Cancel login' }));
    await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    const before = status.mock.calls.length;
    await act(async () => cancelled.resolve(CODEX_ACCOUNT));
    await waitFor(() => expect(status.mock.calls.length).toBeGreaterThan(before));
    await act(async () => poll.resolve(PENDING_ACCOUNT));
    expectHeld();
    await act(async () => fresh.reject(new TypeError('Private login detail')));
    await codex.findByText(failedResultRead);
    expect(codex.getByRole('alert')).toHaveTextContent(failedResultRead);
    expect(codex.getByRole('button', { name: 'Try again' })).toBeEnabled();
    expect(screen.queryByText("Couldn't refresh login status.")).toBeNull();
    expect(document.body.textContent).not.toContain('Private login detail');
    expectHeld();

    const attempts = status.mock.calls.length;
    status.mockResolvedValue(CODEX_ACCOUNT);
    await retryResultRead(user);
    await waitFor(() => expect(codex.getByRole('button', { name: 'Start login' })).toBeEnabled());
    expect(status.mock.calls.length).toBeGreaterThan(attempts);
    expect(codex.queryByRole('alert')).toBeNull();
    expect(codex.queryByText('ABCD-EFGH')).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(client.operations['provider-subscription.login-start']).not.toHaveBeenCalled();
  });

  it('shows a failed device-code status poll and retries it explicitly', async () => {
    const user = userEvent.setup();
    const getAccountStatus = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(500, 'Status failed.'))
      .mockResolvedValue(PENDING_ACCOUNT);
    const client = makeClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts: providerId === 'openai-codex' ? [PENDING_ACCOUNT] : [],
              })
          ),
        'provider-subscription.account-status': getAccountStatus,
      },
    });
    renderScreen(client);

    expect(await screen.findByText("Couldn't refresh login status.")).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(getAccountStatus).toHaveBeenCalledTimes(2));
  });

  it('checks an unanswered logout without repeating it and lets the person start a new logout', async () => {
    const user = userEvent.setup();
    const logoutAccount = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(500, 'Internal Server Error'))
      .mockResolvedValue(CODEX_ACCOUNT);
    const client = makeClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts: providerId === 'openai-codex' ? [LOGGED_IN_ACCOUNT] : [],
              })
          ),
        'provider-subscription.account-status': vi.fn().mockResolvedValue(LOGGED_IN_ACCOUNT),
        'provider-subscription.account-logout': logoutAccount,
      },
    });
    renderScreen(client);

    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    expect(within(codex).queryByRole('button', { name: 'Start login' })).not.toBeInTheDocument();
    await user.click(within(codex).getByText('Account settings'));
    await user.click(within(codex).getByRole('button', { name: 'Log out' }));
    await within(codex).findByText(unknownOutcome.logout);
    expect(logoutAccount).toHaveBeenCalledOnce();
    const first = structuredClone(logoutAccount.mock.calls[0]);
    const status = vi.mocked(client.operations['provider-subscription.account-status']);
    const before = status.mock.calls.length;
    expect(within(codex).queryByRole('button', { name: repeatLabel })).toBeNull();
    await lookAgain(user, within(codex));
    await waitFor(() => expect(status.mock.calls.length).toBeGreaterThan(before));
    expect(within(codex).getByText(unknownOutcome.logout)).toBeVisible();
    await leaveChange(user, within(codex));
    expect(logoutAccount).toHaveBeenCalledOnce();
    await user.click(within(codex).getByRole('button', { name: 'Log out' }));
    await waitFor(() => expect(logoutAccount).toHaveBeenCalledTimes(2));
    expect(logoutAccount.mock.calls[1][0]).toEqual(first[0]);
    expect(logoutAccount.mock.calls[1][1].requestId).toEqual(expect.any(String));
    expect(logoutAccount.mock.calls[1][1].requestId).not.toBe(first[1].requestId);
  });

  it('refreshes only the selected quota pair and updates last checked and reset times', async () => {
    const user = userEvent.setup();
    const listProviders = vi.fn().mockResolvedValue(PROVIDERS);
    const listAccounts = vi
      .fn()
      .mockImplementation(
        ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
          Promise.resolve({
            accounts: providerId === 'openai-codex' ? [LOGGED_IN_ACCOUNT] : [],
          })
      );
    let codexQuotaReads = 0;
    const getAccountQuota = vi
      .fn()
      .mockImplementation(
        ({
          subscriptionProviderId: providerId,
          accountSlotId,
        }: {
          subscriptionProviderId: string;
          accountSlotId: string;
        }) => {
          if (providerId === 'openai-codex' && accountSlotId === 'primary') {
            codexQuotaReads += 1;
            return Promise.resolve(
              codexQuotaReads === 1
                ? CODEX_QUOTA
                : {
                    ...CODEX_QUOTA,
                    observedAt: REFRESHED_AT,
                    windows: [
                      {
                        id: 'primary',
                        usedPercent: 40.4,
                        remainingPercent: 59.6,
                        resetsAt: REFRESHED_AT,
                      },
                      { id: 'secondary', usedPercent: 99.6, remainingPercent: 0.4 },
                    ],
                  }
            );
          }
          return Promise.resolve({ ...XAI_QUOTA, accountSlotId });
        }
      );
    const client = makeConnectedClient({
      listProviders,
      operations: {
        'provider-subscription.account-list': listAccounts,
        'provider-subscription.account-quota': getAccountQuota,
      },
    });
    renderScreen(client);

    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    expect(await screen.findByText('Last checked', { exact: false })).toBeInTheDocument();
    expect(
      within(codex)
        .getAllByRole('time')
        .some((node) => node.getAttribute('datetime') === TIMESTAMP)
    ).toBe(true);
    const accountsAfterLoad = listAccounts.mock.calls.length;
    const quotaAfterLoad = getAccountQuota.mock.calls.length;
    expect(quotaAfterLoad).toBe(1);
    expect(codexQuotaReads).toBe(1);

    await user.click(within(codex).getByRole('button', { name: 'Refresh quota' }));
    await waitFor(() => {
      expect(
        within(codex)
          .getAllByRole('time')
          .some((node) => node.getAttribute('datetime') === REFRESHED_AT)
      ).toBe(true);
    });
    expect(codexQuotaReads).toBe(2);
    expect(getAccountQuota).toHaveBeenCalledTimes(quotaAfterLoad + 1);
    expect(getAccountQuota).toHaveBeenLastCalledWith({
      subscriptionProviderId: 'openai-codex',
      accountSlotId: 'primary',
    });
    expect(listAccounts.mock.calls.length).toBe(accountsAfterLoad);
    expect(listProviders).toHaveBeenCalledTimes(1);
  });

  it('shows configured provider profiles and the logical Gateway catalog', async () => {
    const client = makeClient();
    renderScreen(client);

    expect((await screen.findAllByText('Demo provider')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('gpt-strong').length).toBeGreaterThan(0);
    expect(screen.getByText('Default: default')).toBeInTheDocument();
    expect(screen.getByText(/Provider is ready\./)).toBeInTheDocument();
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
    expect(client.operations['config.bundle-apply']).not.toHaveBeenCalled();
  });

  it('retains marked Local speech state after refresh failure and hides it after action denial', async () => {
    const user = userEvent.setup();
    const client = makeClient({ operations: { 'local-ai.enable': vi.fn() } });
    const localStatus = vi.mocked(client.operations['local-ai.status']);
    const { queryClient } = renderScreen(client);
    await screen.findByText('Local speech');
    const card = screen.getByText('Local speech').parentElement as HTMLElement;
    await within(card).findByText(/disabled/);
    const first = card.querySelector('time')?.getAttribute('dateTime');
    expect(first).toBeTruthy();
    expect(within(card).getByText('Fresh')).toBeInTheDocument();

    localStatus.mockRejectedValueOnce(new ApiCallError(500, 'private'));
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: [...settingsKeys.aiInterface, 'local-ai'] });
    });
    expect(await within(card).findByText('Retained')).toBeInTheDocument();
    expect(within(card).queryByText('Fresh')).not.toBeInTheDocument();
    expect(card.querySelector('time')?.getAttribute('dateTime')).toBe(first);

    vi.mocked(client.operations['local-ai.enable']).mockImplementationOnce(
      deniedCommands(queryClient, coreFailure(403, 'forbidden', 'denied'))['local-ai.enable']
    );
    localStatus.mockRejectedValueOnce(new ApiCallError(403, 'denied'));
    await user.click(within(card).getByRole('switch', { name: 'I accept the model license' }));
    await user.click(within(card).getByRole('button', { name: 'Enable local speech' }));
    await waitFor(() => expect(card.querySelector('time')).not.toBeInTheDocument());
    expect(within(card).queryByText('Retained')).not.toBeInTheDocument();
    expect(within(card).queryByText('Fresh')).not.toBeInTheDocument();

    const statusAlert = within(card)
      .getByText('Access denied: Local speech status', { exact: false })
      .closest('[role="alert"]') as HTMLElement;
    await user.click(within(statusAlert).getByRole('button', { name: 'Try again' }));
    expect(await within(card).findByText(/disabled/)).toBeInTheDocument();
    expect(within(card).getByText('Fresh')).toBeInTheDocument();
    expect(within(card).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('hides observed Local Small LLM state after disable denial and retries the status read', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      operations: {
        'local-ai.status': vi.fn().mockResolvedValue({
          backends: [
            {
              backendId: 'llama-cpp',
              enabled: true,
              selectedModelId: 'qwen3-4b-instruct',
              phase: 'ready',
              bytesReceived: 0,
              bytesTotal: null,
              license: 'Apache-2.0',
              downloadBytes: 2_500_000_000,
            },
          ],
        }),
        'local-ai.disable': vi.fn(),
      },
    });
    const { queryClient } = renderScreen(client);
    vi.mocked(client.operations['local-ai.disable']).mockImplementation(
      deniedCommands(queryClient, coreFailure(403, 'forbidden', 'private llm denial'))[
        'local-ai.disable'
      ]
    );
    await screen.findByText('Local Small LLM');
    const card = screen.getByText('Local Small LLM').parentElement as HTMLElement;
    expect(await within(card).findByText(/ready/)).toBeInTheDocument();
    expect(within(card).getByText('Fresh')).toBeInTheDocument();
    vi.mocked(client.operations['local-ai.status']).mockRejectedValueOnce(
      new ApiCallError(403, 'private llm denial')
    );
    await user.click(within(card).getByRole('button', { name: 'Disable local LLM' }));
    await waitFor(() => expect(card.querySelector('time')).not.toBeInTheDocument());
    expect(within(card).queryByText(/ready/)).not.toBeInTheDocument();
    expect(within(card).queryByText('Fresh')).not.toBeInTheDocument();
    expect(within(card).queryByText('Retained')).not.toBeInTheDocument();
    expect(within(card).queryByText(/private llm denial/)).not.toBeInTheDocument();

    const statusAlert = within(card)
      .getByText('Access denied: Local Small LLM status', { exact: false })
      .closest('[role="alert"]') as HTMLElement;
    await user.click(within(statusAlert).getByRole('button', { name: 'Try again' }));
    expect(await within(card).findByText(/ready/)).toBeInTheDocument();
    expect(within(card).getByText('Fresh')).toBeInTheDocument();
    expect(within(card).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('creates an oauth provider profile bound to an existing subscription account slot', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    renderScreen(client);

    await user.type(await screen.findByLabelText('Provider id'), 'codex-work');
    await user.type(screen.getByLabelText('Provider display name'), 'Codex work');
    await user.click(screen.getByRole('button', { name: /Provider kind/ }));
    await user.click(
      within(await screen.findByRole('listbox')).getByRole('option', { name: 'oauth' })
    );
    expect(screen.queryByLabelText('Vendor')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Subscription account/ }));
    await user.click(
      within(await screen.findByRole('listbox')).getByRole('option', {
        name: 'OpenAI Codex · primary',
      })
    );
    await user.type(screen.getByLabelText('Provider models'), 'gpt-5');
    await user.type(screen.getByLabelText('Default model'), 'gpt-5');
    await user.click(screen.getByRole('button', { name: 'Create provider profile' }));

    await waitFor(() => expect(client.operations['config.apply']).toHaveBeenCalled());
    const created = vi.mocked(client.operations['config.apply']).mock.calls[0]?.[0];
    expect(created).toMatchObject({
      key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'codex-work' },
      expectedReadSet: baseSet(null),
      remove: false,
    });
    const doc = JSON.parse(created!.text!);
    expect(doc).toMatchObject({
      schemaVersion: 2,
      id: 'codex-work',
      kind: 'oauth',
      vendor: 'openai_codex',
      credentialSource: {
        kind: 'subscription',
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
      },
    });
    expect(created?.text).not.toContain('secretRef');
    expect(created?.text).not.toContain('baseUrl');
    expect(await screen.findByText(/Provider saved/)).toBeInTheDocument();
  });

  const repeatKey = 'Enter the same API key again';
  const createProvider = 'Create provider profile';
  const openrouterKey: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'openrouter',
  };

  async function enterProvider(user: ReturnType<typeof userEvent.setup>) {
    const idInput = await screen.findByLabelText('Provider id');
    const nameInput = screen.getByLabelText('Provider display name');
    await user.type(idInput, 'openrouter');
    await user.type(nameInput, 'OpenRouter');
    await user.click(screen.getByRole('button', { name: /Provider kind/ }));
    await user.click(
      within(await screen.findByRole('listbox')).getByRole('option', { name: 'custom' })
    );
    await user.type(screen.getByLabelText('Vendor'), 'openrouter');
    await user.type(screen.getByLabelText('Base URL'), 'https://openrouter.ai/api/v1');
    await user.type(screen.getByLabelText('Provider models'), 'openai/gpt-5.1, openai/gpt-4.1');
    await user.type(screen.getByLabelText('Default model'), 'openai/gpt-5.1');
    expect(screen.getByRole('button', { name: 'Create provider profile' })).toBeDisabled();
    const initialKeyInput = screen.getByLabelText('Initial API key');
    await user.type(initialKeyInput, API_KEY);

    return { idInput, nameInput, initialKeyInput };
  }
  async function sendProvider(user: ReturnType<typeof userEvent.setup>) {
    const fields = await enterProvider(user);
    await user.click(screen.getByRole('button', { name: createProvider }));
    return fields;
  }
  it('uses a new Vault reference and returns only the profile fields after a refused creation', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    let rejectFirst!: (error: unknown) => void;
    const firstPending = new Promise<never>((_resolve, reject) => {
      rejectFirst = reject;
    });

    vi.mocked(client.operations['config.apply']).mockReturnValueOnce(firstPending);
    const { queryClient } = renderScreen(client);
    const { idInput, nameInput, initialKeyInput } = await sendProvider(user);
    await waitFor(() => expect(client.operations['config.apply']).toHaveBeenCalledTimes(1));
    // While still pending: key is cleared immediately, never in mutation variables, and form inputs are frozen.
    expect(initialKeyInput).toHaveValue('');
    expect(idInput).toBeDisabled();
    expect(nameInput).toBeDisabled();
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state.variables)
      )
    ).not.toContain(API_KEY);

    expect(document.body.textContent).not.toContain(API_KEY);
    expect(JSON.stringify(readSentChanges(client))).not.toContain(API_KEY);
    await act(async () => {
      rejectFirst(await coreFailure(400, 'invalid_request', 'Fixture create failed.'));
    });
    await waitFor(() => expect(idInput).toBeEnabled());
    expect(idInput).toHaveValue('openrouter');
    expect(nameInput).toHaveValue('OpenRouter');

    const created = vi.mocked(client.operations['config.apply']).mock.calls[0]?.[0];
    expect(created).toMatchObject({
      key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'openrouter' },
      expectedReadSet: baseSet(null),
      remove: false,
      initialProviderApiKey: API_KEY,
    });
    expect(created?.text).not.toContain(API_KEY);
    expect(initialKeyInput).toHaveValue('');
    expect(document.body.textContent).not.toContain(API_KEY);
    const firstDoc = JSON.parse(created!.text!);
    expect(firstDoc.schemaVersion).toBe(2);
    expect(firstDoc.id).toBe('openrouter');
    expect(firstDoc.credentialSource.kind).toBe('vault-key');
    expect(firstDoc.credentialSource.secretRef).toMatch(
      /^vault:\/\/vault_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(firstDoc.defaultModel).toBe('openai/gpt-5.1');

    expect(screen.queryByRole('button', { name: 'Review current state' })).toBeNull();
    await user.type(initialKeyInput, API_KEY);
    expect(screen.getByRole('button', { name: createProvider })).toBeEnabled();
  });

  it('keeps the unanswered creation above the form and repeats only with a newly typed key', async () => {
    const user = userEvent.setup();
    let failDiagnostics = false;
    const diagnostics = vi
      .fn()
      .mockImplementation(async () =>
        failDiagnostics
          ? Promise.reject(new ApiCallError(403, 'Diagnostics refresh denied'))
          : GATEWAY_DIAGNOSTICS
      );
    const client = makeClient({ operations: { 'diagnostics.app': diagnostics } });

    const apply = vi
      .mocked(client.operations['config.apply'])
      .mockRejectedValueOnce(new TypeError('Lost reply'))
      .mockResolvedValueOnce(configApplyResult(openrouterKey, REV_2, { replayed: true }));
    renderScreen(client);
    const { initialKeyInput } = await sendProvider(user);
    expect(await screen.findByText(unknownOutcome.provider)).toBeVisible();
    expectProviderFields(false, true);
    expect(initialKeyInput).toHaveValue('');
    expect(screen.getByRole('button', { name: repeatLabel })).toBeDisabled();
    expect(screen.getByRole('button', { name: createProvider })).toBeDisabled();
    const first = structuredClone(apply.mock.calls[0]!);
    expect(first[0]).toMatchObject({
      requestId: expect.any(String),
      expectedReadSet: baseSet(null),
      text: expect.any(String),
      initialProviderApiKey: API_KEY,
    });
    failDiagnostics = true;
    await user.click(screen.getByRole('button', { name: 'Refresh status' }));
    await waitFor(() => expect(screen.queryByLabelText('Provider id')).toBeNull());
    expect(screen.getByText(unknownOutcome.provider)).toBeVisible();
    expect(screen.getByRole('button', { name: repeatLabel })).toBeDisabled();
    await user.type(screen.getByLabelText(repeatKey), API_KEY);
    await repeatChange(user);
    await waitFor(() => expect(apply.mock.calls).toEqual([first, first]));
    await waitFor(() => expect(screen.queryByText(unknownOutcome.provider)).toBeNull());
  });

  function expectProviderFields(
    bundle: boolean,
    locked: boolean,
    id = bundle ? 'absent-gw-local' : 'openrouter'
  ) {
    const fields: Record<string, string> = {
      'Provider id': id,
      'Provider display name': bundle ? 'Absent GW Local' : 'OpenRouter',
      Vendor: bundle ? 'rivers' : 'openrouter',
      'Base URL': bundle ? 'https://rivers.example.com' : 'https://openrouter.ai/api/v1',
      'Provider models': bundle ? 'llama-3' : 'openai/gpt-5.1, openai/gpt-4.1',
      'Default model': bundle ? 'llama-3' : 'openai/gpt-5.1',
    };
    if (bundle) {
      fields['Add to model setup id (optional)'] = 'bundled-tier';
      fields['Model setup display name (optional)'] = 'Bundled Tier';
    } else fields['Initial API key'] = '';
    for (const [name, value] of Object.entries(fields)) {
      const field = screen.getByLabelText(name);
      if (name === 'Initial API key') expect((field as HTMLInputElement).value.length).toBe(0);
      else expect(field, name).toHaveValue(value);
      if (locked) expect(field, name).toBeDisabled();
      else expect(field, name).toBeEnabled();
    }
    const picker = screen.getByRole('button', { name: /Provider kind/ });
    expect(picker).toHaveAccessibleName(bundle ? /local/ : /custom/);
    if (locked) expect(picker).toBeDisabled();
    else expect(picker).toBeEnabled();
  }

  it('requires a retained account choice even after typing a new slot', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    renderScreen(client);
    await user.type(await screen.findByLabelText('Setup Provider id'), 'second-provider');
    await user.type(screen.getByLabelText('Setup account slot'), 'secondary');
    await user.type(screen.getByLabelText('Setup models'), 'gpt-5');
    await user.click(screen.getByRole('switch', { name: 'Use a retained account slot' }));
    const add = screen.getByRole('button', { name: 'Add subscription Provider' });
    expect(add).toBeDisabled();
    await user.click(add);
    for (const op of [
      'provider-subscription.account-create',
      'config.validate',
      'config.apply',
      'provider-subscription.login-start',
    ] as const)
      expect(client.operations[op]).not.toHaveBeenCalled();
  });

  it.each(['provider', 'bundle'] as const)(
    'keeps one new provider through a lost answer, Leave it and leaving the page (%s)',
    async (kind) => {
      const bundle = kind === 'bundle';
      const user = userEvent.setup();
      const client = makeClient();
      const next = 'second-profile';
      const apply = vi
        .mocked(client.operations['config.apply'])
        .mockRejectedValue(new TypeError('Failed to fetch'));
      const operation = vi.mocked(client.operations['config.bundle-apply']);
      const publish = vi
        .fn<CoreClient['operations']['config.bundle-apply']>()
        .mockRejectedValue(new TypeError('Failed to fetch'));
      const previews = vi
        .fn<CoreClient['operations']['config.bundle-apply']>()
        .mockResolvedValueOnce(bundlePreview('absent-gw-local', 'bundled-tier', null))
        .mockResolvedValueOnce(bundlePreview(next, 'bundled-tier', null));
      operation.mockImplementation((input) => (input.dryRun ? previews(input) : publish(input)));
      vi.mocked(client.operations['config.read']).mockImplementation(async ({ key }) =>
        defaultProviderRead(key)
      );
      const view = renderScreen(client);
      const secondKey = crypto.randomUUID();
      function checkPrivacy() {
        const retained = JSON.stringify([
          document.body.innerHTML,
          readSentChanges(client),
          view.queryClient
            .getQueryCache()
            .getAll()
            .map((q) => [q.queryKey, q.state]),
          view.queryClient
            .getMutationCache()
            .getAll()
            .map((m) => m.state),
        ]);
        for (const secret of [API_KEY, secondKey]) expect(retained.includes(secret)).toBe(false);
      }
      const notice = bundle ? unknownOutcome.localBundle : unknownOutcome.provider;
      if (bundle) await submitLocalBundle(user, true);
      else await sendProvider(user);
      const sent = bundle ? publish : apply;
      async function shown(locked: boolean) {
        await screen.findByLabelText('Provider id');
        if (locked) expect(await screen.findByText(notice)).toBeVisible();
        else expect(screen.queryByText(notice)).toBeNull();
        expectProviderFields(bundle, locked);
        expect(sent).toHaveBeenCalledTimes(1);
        checkPrivacy();
      }
      await shown(true);
      view.remountInSameSession();
      await shown(true);
      await leaveChange(user);
      await shown(false);
      view.remountInSameSession();
      await shown(false);
      if (!bundle) await user.type(screen.getByLabelText('Initial API key'), API_KEY);
      const id = screen.getByLabelText('Provider id');
      await user.clear(id);
      await user.type(id, next);
      expectProviderFields(bundle, false, next);
      checkPrivacy();
      if (!bundle) {
        expect(screen.getByRole('button', { name: createProvider })).toBeDisabled();
        await user.type(screen.getByLabelText('Initial API key'), secondKey);
      }
      await user.click(screen.getByRole('button', { name: createProvider }));
      await waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
      await screen.findByText(notice);
      checkPrivacy();
      expect(sent.mock.calls[1]![0].requestId).toEqual(expect.any(String));
      expect(sent.mock.calls[1]![0].requestId).not.toBe(sent.mock.calls[0]![0].requestId);
      if (!bundle) {
        expect(operation).not.toHaveBeenCalled();
        const [first, second] = apply.mock.calls;
        const { initialProviderApiKey, text, ...body } = second![0];
        expect(initialProviderApiKey === secondKey).toBe(true);
        expect(JSON.stringify(second).includes(API_KEY)).toBe(false);
        expect(body).toEqual({
          key: { ...openrouterKey, instanceId: next },
          remove: false,
          reason: `Create provider profile ${next}`,
          expectedReadSet: baseSet(null),
          requestId: expect.any(String),
        });
        const profile = JSON.parse(text!);
        expect(profile).toEqual({
          schemaVersion: 2,
          id: next,
          displayName: 'OpenRouter',
          kind: 'custom',
          vendor: 'openrouter',
          baseUrl: 'https://openrouter.ai/api/v1',
          models: ['openai/gpt-5.1', 'openai/gpt-4.1'],
          defaultModel: 'openai/gpt-5.1',
          credentialSource: {
            kind: 'vault-key',
            secretRef: expect.stringMatching(/^vault:\/\/vault_/),
          },
        });
        expect(profile.credentialSource.secretRef).not.toBe(
          JSON.parse(first![0].text!).credentialSource.secretRef
        );
        expect((screen.getByLabelText('Initial API key') as HTMLInputElement).value.length).toBe(0);
      } else {
        expect(apply).not.toHaveBeenCalled();
        expect(previews).toHaveBeenCalledTimes(2);
        const preview = previews.mock.calls[1]![0];
        const { files, manifest, ...body } = preview;
        expect(body).toEqual({
          scopeKind: 'server',
          ownerId: 'server',
          requestId: expect.any(String),
          dryRun: true,
          reason: 'Create provider second-profile with model route bundled-tier',
          expectedReadSets: {
            'provider/second-profile': baseSet(null),
            'gateway/default': baseSet(null),
          },
          bindings: { credentials: {}, principals: {}, resources: {} },
        });
        expect(Object.keys(files).sort()).toEqual([
          'gateway/default.json',
          'provider/second-profile.json',
        ]);
        expect(JSON.parse(files['provider/second-profile.json']!)).toEqual({
          schemaVersion: 2,
          id: next,
          displayName: 'Absent GW Local',
          kind: 'local',
          vendor: 'rivers',
          baseUrl: 'https://rivers.example.com',
          models: ['llama-3'],
          defaultModel: 'llama-3',
          credentialSource: { kind: 'none' },
        });
        expect(JSON.parse(files['gateway/default.json']!)).toEqual({
          schemaVersion: 1,
          requiredFeatures: ['gateway.routing.v1'],
          enabled: true,
          logicalModels: [
            {
              id: 'bundled-tier',
              displayName: 'Bundled Tier',
              contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
              routes: [
                { id: 'second-profile-llama-3', providerProfileId: next, providerModel: 'llama-3' },
              ],
            },
          ],
        });
        expect(manifest).toEqual({
          schemaVersion: 1,
          requiredFeatures: [],
          scopeKind: 'server',
          documents: [
            {
              kind: 'provider',
              instanceId: next,
              path: 'provider/second-profile.json',
              documentVersion: 2,
              digest: expect.any(String),
              byteLength: expect.any(Number),
            },
            {
              kind: 'gateway',
              instanceId: 'default',
              path: 'gateway/default.json',
              documentVersion: 1,
              digest: expect.any(String),
              byteLength: expect.any(Number),
            },
          ],
        });
        const reviewed = bundlePreview(next, 'bundled-tier', null);
        expect(publish.mock.calls[1]).toEqual([
          {
            ...preview,
            dryRun: false,
            reviewDigest: REV_2,
            expectedReadSets: {
              'provider/second-profile': baseSet(null),
              'gateway/default': reviewed.results[1]!.readSet,
            },
          },
        ]);
      }
    }
  );

  it.each(['idempotency_key_conflict', 'recovery_required', 'forbidden'])(
    'keeps the first creation unknown when the repeat returns %s',
    async (code) => {
      const user = userEvent.setup();
      const client = makeClient();
      const apply = vi
        .mocked(client.operations['config.apply'])
        .mockRejectedValueOnce(new TypeError('Lost reply'))
        .mockRejectedValueOnce(
          await coreFailure(code === 'forbidden' ? 403 : 409, code, 'Private reason')
        );
      renderScreen(client);
      await sendProvider(user);
      await screen.findByText(unknownOutcome.provider);
      const first = structuredClone(apply.mock.calls[0]!);
      const otherKey = ['other', 'provider', 'key', 'value'].join('-');
      const mismatch = code === 'idempotency_key_conflict';
      const typed = mismatch ? otherKey : API_KEY;
      await user.type(screen.getByLabelText(repeatKey), typed);
      await repeatChange(user);
      if (mismatch) {
        expect(
          await screen.findByText(
            "This is not the same key as before. We still don't know if the first save went through."
          )
        ).toBeVisible();
        expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
        expect(screen.queryByLabelText(repeatKey)).toBeNull();
        expect(screen.getByRole('button', { name: lookLabel })).toBeEnabled();
        expect(screen.getByRole('button', { name: leaveLabel })).toBeEnabled();
      } else {
        expect(await screen.findByText(/^Couldn't check just now/)).toBeVisible();
        const input = screen.getByLabelText(repeatKey);
        expect(input).toBeEnabled();
        expect(input).toHaveValue('');
        expect(screen.getByRole('button', { name: repeatLabel })).toBeDisabled();
      }
      expect(apply).toHaveBeenCalledTimes(2);
      expect(apply.mock.calls[1]![0]).toEqual({ ...first[0], initialProviderApiKey: typed });
      expect(screen.getByText(unknownOutcome.provider)).toBeVisible();
      expect(screen.queryByText(/not created|not saved|Private reason/i)).toBeNull();
      expect(JSON.stringify(readSentChanges(client))).not.toContain(typed);
    }
  );

  it('does not overwrite a provider created by another person while the form was open', async () => {
    const user = userEvent.setup();
    let exists = false;
    const apply = vi.fn().mockImplementation(async () => {
      exists = true;
      throw await coreFailure(409, 'config_revision_conflict', 'Changed');
    });
    const client = makeClient({
      operations: {
        'config.apply': apply,
        'config.read': withGateway(async (key) =>
          exists && key.instanceId === 'openrouter'
            ? configRead(key, REV_2, {
                schemaVersion: 2,
                id: 'openrouter',
                displayName: 'Other profile',
                kind: 'custom',
                models: ['demo'],
                defaultModel: 'demo',
              })
            : defaultProviderRead(key)
        ),
      },
    });
    renderScreen(client);
    await sendProvider(user);
    await user.click(await screen.findByRole('button', { name: 'Review current state' }));
    expect(
      await screen.findByText(/Provider "openrouter" already exists at revision/)
    ).toHaveTextContent(REV_2);
    await user.type(screen.getByLabelText('Initial API key'), API_KEY);
    expect(screen.getByRole('button', { name: createProvider })).toBeDisabled();
    expect(apply).toHaveBeenCalledOnce();
    expect(apply.mock.calls[0]![0].expectedReadSet).toEqual(baseSet(null));
  });

  function bundlePreview(
    provider: string,
    model: string,
    revision: string | null
  ): Awaited<ReturnType<CoreClient['operations']['config.bundle-apply']>> {
    return {
      dryRun: true,
      scopeKind: 'server',
      ownerId: 'server',
      missingBindings: [],
      reviewDigest: REV_2,
      results: [
        {
          key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: provider },
          readSet: baseSet(null),
          revisionId: null,
          documentDigest: REV_PROVIDER,
          horizons: [],
          warnings: [],
        },
        {
          key: { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' },
          readSet: {
            ...baseSet(revision),
            dependencies: [
              {
                kind: 'gateway-provider-route',
                target: JSON.stringify([
                  'logicalModels',
                  model,
                  `${provider}-llama-3`,
                  provider,
                  'llama-3',
                ]),
                status: 'resolved',
                revisionId: null,
                digest: REV_PROVIDER,
              },
            ],
          },
          revisionId: revision,
          documentDigest: REV_GATEWAY,
          horizons: [],
          warnings: [],
        },
      ],
    };
  }
  async function submitLocalBundle(user: ReturnType<typeof userEvent.setup>, full = false) {
    await user.type(await screen.findByLabelText('Provider id'), 'absent-gw-local');
    await user.type(screen.getByLabelText('Provider display name'), 'Absent GW Local');
    await user.click(screen.getByRole('button', { name: /Provider kind/ }));
    await user.click(
      within(await screen.findByRole('listbox')).getByRole('option', { name: 'local' })
    );
    if (full) {
      await user.type(screen.getByLabelText('Vendor'), 'rivers');
      await user.type(screen.getByLabelText('Base URL'), 'https://rivers.example.com');
    }
    await user.type(screen.getByLabelText('Provider models'), 'llama-3');
    await user.type(screen.getByLabelText('Default model'), 'llama-3');
    await user.type(screen.getByLabelText('Add to model setup id (optional)'), 'bundled-tier');
    await user.type(screen.getByLabelText('Model setup display name (optional)'), 'Bundled Tier');
    await user.click(screen.getByRole('button', { name: 'Create provider profile' }));
  }
  it.each([
    ['changed', 'Gateway has since changed.'],
    ['removed', 'Gateway has since been removed.'],
    ['unavailable', 'Could not read the current setting.'],
  ] as const)(
    'keeps both receipts when the Gateway is %s after a repeated bundle save',
    async (outcome, notice) => {
      const user = userEvent.setup();
      const client = makeClient();
      const bundle = vi.mocked(client.operations['config.bundle-apply']);
      const publish = vi
        .fn(bundle.getMockImplementation()!)
        .mockRejectedValueOnce(new TypeError('Failed to fetch'));
      let committed = false;
      bundle.mockImplementation(async (input) => {
        if (input.dryRun) return bundlePreview('absent-gw-local', 'bundled-tier', null);
        const reply = await publish(input);
        committed = true;
        return { ...reply, replayed: true };
      });
      vi.mocked(client.operations['config.read']).mockImplementation(async ({ key }) => {
        if (key.kind === 'gateway') {
          if (!committed) return configRead(key, null, null);
          if (outcome === 'unavailable') throw new TypeError('Failed to fetch');
          if (outcome === 'removed')
            return {
              ...configRead(key, REV_GATEWAY, null),
              selectedRevision: makeRevision(key, REV_GATEWAY, true),
            };
          return configRead(key, REV_GATEWAY, {
            schemaVersion: 1,
            requiredFeatures: ['gateway.routing.v1'],
            enabled: true,
            logicalModels: [],
          });
        }
        if (committed && key.kind === 'provider' && key.instanceId === 'absent-gw-local') {
          return configRead(
            key,
            REV_2,
            JSON.parse(publish.mock.calls[0]![0].files['provider/absent-gw-local.json']!)
          );
        }
        return defaultProviderRead(key);
      });
      renderScreen(client);
      await submitLocalBundle(user);
      await screen.findByText(unknownOutcome.localBundle);
      const first = structuredClone(publish.mock.calls[0]);
      await repeatChange(user);
      await screen.findByText(notice, { exact: false });
      expect(publish.mock.calls).toEqual([first, first]);
      expect(
        screen.getByText(`Provider · absent-gw-local saved · revision ${REV_2}.`, { exact: false })
      ).toBeVisible();
      expect(
        screen.getByText(`Gateway saved · revision ${REV_2}.`, { exact: false })
      ).toBeVisible();
      expect(screen.queryByText(/Provider · absent-gw-local has since/)).toBeNull();
      expect(screen.queryByText(unknownOutcome.localBundle)).toBeNull();
    }
  );
  function gatewayWithCorePreset(key: ConfigEntityKey, revision: string) {
    return configRead(key, revision, {
      schemaVersion: 1,
      requiredFeatures: ['gateway.routing.v1'],
      enabled: true,
      logicalModels: [
        {
          id: 'core',
          displayName: 'Core',
          contextManagement: [{ type: 'compaction', compactThreshold: 8_000 }],
          routes: 'preset',
        },
      ],
    });
  }

  async function startCoreReplacement(
    user: ReturnType<typeof userEvent.setup>,
    fill: (field: HTMLElement, text: string) => Promise<void>
  ) {
    await fill(await screen.findByLabelText('Provider id'), 'stale-preset-local');
    await fill(screen.getByLabelText('Provider display name'), 'Stale Preset Local');
    await user.click(screen.getByRole('button', { name: /Provider kind/ }));
    await user.click(
      within(await screen.findByRole('listbox')).getByRole('option', { name: 'local' })
    );
    await fill(screen.getByLabelText('Provider models'), 'llama-3');
    await fill(screen.getByLabelText('Default model'), 'llama-3');
    await fill(screen.getByLabelText('Add to model setup id (optional)'), 'core');
    await user.click(screen.getByRole('button', { name: 'Create provider profile' }));

    return screen.findByRole('switch', {
      name: 'Replace preset routes for core with this single provider',
    });
  }

  it('shows the whole preset replacement after leaving the page without an answer', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    let gatewayRevision = REV_GATEWAY;
    const provider = 'stale-preset-local';
    const previews = vi
      .fn<CoreClient['operations']['config.bundle-apply']>()
      .mockResolvedValueOnce(bundlePreview(provider, 'core', REV_GATEWAY))
      .mockResolvedValueOnce(bundlePreview(provider, 'core', REV_2));
    const publish = vi
      .fn<CoreClient['operations']['config.bundle-apply']>()
      .mockRejectedValue(new TypeError('Failed to fetch'));
    vi.mocked(client.operations['config.bundle-apply']).mockImplementation((input) =>
      input.dryRun ? previews(input) : publish(input)
    );
    vi.mocked(client.operations['config.read']).mockImplementation(async ({ key }) =>
      key.kind === 'gateway'
        ? gatewayWithCorePreset(key, gatewayRevision)
        : defaultProviderRead(key)
    );
    const view = renderScreen(client);
    const create = () => screen.getByRole('button', { name: 'Create provider profile' });
    const replacement = () =>
      screen.findByRole('switch', {
        name: 'Replace preset routes for core with this single provider',
      });
    const initial = await startCoreReplacement(user, async (field, text) => {
      await user.type(field, text);
    });
    expect(initial).not.toBeChecked();
    await user.click(initial);
    await user.click(create());
    await screen.findByRole('button', { name: leaveLabel });
    expect(publish).toHaveBeenCalledOnce();
    const first = publish.mock.calls[0]![0];
    expect(first.expectedReadSets?.['gateway/default']?.expectedRevision).toBe(REV_GATEWAY);
    gatewayRevision = REV_2;
    view.remountInSameSession();
    const held = await replacement();
    expect(held).toBeChecked();
    expect(held).toBeDisabled();
    expect(screen.getByText(unknownOutcome.staleBundle)).toBeVisible();
    const explanation = (revision: string) =>
      screen.getByText('Model setup "core" uses a preset (Gateway revision ' + revision + ')', {
        exact: false,
      });
    expect(explanation(REV_GATEWAY)).toBeVisible();
    await lookAgain(user);
    await screen.findByText(new RegExp('Gateway: revision ' + REV_2));
    expect(explanation(REV_GATEWAY)).toBeVisible();
    expect(await replacement()).toBeChecked();
    expect(await replacement()).toBeDisabled();
    expect(create()).toBeDisabled();
    expect(previews).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
    await leaveChange(user);
    view.remountInSameSession();
    await waitFor(() => expect(create()).toBeEnabled());
    await user.click(create());
    const fresh = await replacement();
    expect(fresh).not.toBeChecked();
    expect(fresh).toBeEnabled();
    expect(explanation(REV_2)).toBeVisible();
    expect(create()).toBeDisabled();
    expect(publish).toHaveBeenCalledOnce();
    await user.click(fresh);
    await user.click(create());
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    expect(previews).toHaveBeenCalledTimes(2);
    for (const call of [previews.mock.calls[1]![0], publish.mock.calls[1]![0]]) {
      expect(call.expectedReadSets?.['gateway/default']?.expectedRevision).toBe(REV_2);
    }
    expect(publish.mock.calls[1]![0].requestId).not.toBe(first.requestId);
  });

  it('bundles a new provider profile and model route atomically, protects routes: "preset" unless explicitly replaced, and emits gateway.routing.v1 on absent or removed Gateway heads', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    async function fill(field: HTMLElement, text: string) {
      await user.click(field);
      await user.paste(text);
    }
    const removedRev = `sha256:${'9'.repeat(64)}`;
    const afterCoreRemovalRev = `sha256:${'e'.repeat(64)}`;
    let gatewayReadMode: 'live-preset' | 'core-removed' | 'absent' | 'removed' = 'live-preset';
    const bundleOperation = vi.mocked(client.operations['config.bundle-apply']);
    const publish = vi.fn<CoreClient['operations']['config.bundle-apply']>(
      bundleOperation.getMockImplementation()!
    );
    const routeReviews = [
      ['bundled-local', 'core', REV_GATEWAY],
      ['absent-gw-local', 'bundled-tier', null],
      ['removed-gw-local', 'restored-tier', removedRev],
      ['stale-preset-local', 'core', REV_GATEWAY],
      ['stale-preset-local', 'core', REV_GATEWAY],
      ['stale-preset-local', 'core', afterCoreRemovalRev],
    ] as const;
    const previews = vi.fn<CoreClient['operations']['config.bundle-apply']>();
    for (const [provider, model, revision] of routeReviews) {
      previews.mockResolvedValueOnce(bundlePreview(provider, model, revision));
    }
    bundleOperation.mockImplementation((input) =>
      input.dryRun ? previews(input) : publish(input)
    );
    function checkPair(previewIndex: number, liveIndex: number) {
      const [provider, model, revision] = routeReviews[previewIndex]!;
      const bases = {
        [`provider/${provider}`]: baseSet(null),
        'gateway/default': baseSet(revision),
      };
      const preview = previews.mock.calls[previewIndex]![0];
      expect(preview.expectedReadSets).toEqual(bases);
      expect(publish.mock.calls[liveIndex]![0]).toEqual({
        ...preview,
        dryRun: false,
        expectedReadSets: {
          ...bases,
          'gateway/default': {
            ...baseSet(revision),
            dependencies: [
              {
                kind: 'gateway-provider-route',
                target: JSON.stringify([
                  'logicalModels',
                  model,
                  `${provider}-llama-3`,
                  provider,
                  'llama-3',
                ]),
                status: 'resolved',
                revisionId: null,
                digest: REV_PROVIDER,
              },
            ],
          },
        },
        reviewDigest: REV_2,
      });
    }
    vi.mocked(client.operations['config.read']).mockImplementation(async ({ key }) => {
      if (key.kind === 'gateway') {
        if (gatewayReadMode === 'absent') {
          return configRead(key, null, null);
        }
        if (gatewayReadMode === 'core-removed') {
          return configRead(key, afterCoreRemovalRev, {
            schemaVersion: 1,
            requiredFeatures: ['gateway.routing.v1'],
            enabled: true,
            logicalModels: [],
          });
        }
        if (gatewayReadMode === 'removed') {
          return {
            key,
            targetGeneration: TARGET_GEN,
            readSet: baseSet(removedRev),
            currentRevisionId: removedRev,
            selectedRevision: {
              key,
              revisionId: removedRev,
              predecessorId: REV_GATEWAY,
              documentDigest: removedRev,
              documentVersion: 1,
              schemaVersion: 1,
              origin: 'publication' as const,
              removed: true,
              publishedAt: TIMESTAMP,
              decisionId: 'dec_rm',
              auditEventId: 'aud_rm',
              reason: 'Removed',
            },
            document: null,
          };
        }
        return gatewayWithCorePreset(key, REV_GATEWAY);
      }
      return defaultProviderRead(key);
    });
    renderScreen(client);

    // 1) Appending onto an existing tier with routes: "preset" is refused until explicitly confirmed.
    await fill(await screen.findByLabelText('Provider id'), 'bundled-local');
    await fill(screen.getByLabelText('Provider display name'), 'Bundled Local');
    await user.click(screen.getByRole('button', { name: /Provider kind/ }));
    await user.click(
      within(await screen.findByRole('listbox')).getByRole('option', { name: 'local' })
    );
    await fill(screen.getByLabelText('Provider models'), 'llama-3');
    await fill(screen.getByLabelText('Default model'), 'llama-3');
    await fill(screen.getByLabelText('Add to model setup id (optional)'), 'core');
    await user.click(screen.getByRole('button', { name: 'Create provider profile' }));

    expect(
      await screen.findByText(
        new RegExp(
          `Model setup "core" uses a preset \\(Gateway revision ${REV_GATEWAY}\\)\\. Edit its preset in Model routes instead`
        )
      )
    ).toBeVisible();
    expect(client.operations['config.bundle-apply']).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Create provider profile' })).toBeDisabled();

    // Explicit opt-in replaces the preset tier with the single explicit route.
    await user.click(
      screen.getByRole('switch', {
        name: 'Replace preset routes for core with this single provider',
      })
    );
    await user.click(screen.getByRole('button', { name: 'Create provider profile' }));

    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
    const presetReplaceReq = publish.mock.calls[0]![0];
    checkPair(0, 0);
    const replacedGatewayDoc = JSON.parse(presetReplaceReq.files['gateway/default.json']!);
    expect(replacedGatewayDoc.logicalModels[0]).toMatchObject({
      id: 'core',
      routes: [
        {
          id: 'bundled-local-llama-3',
          providerProfileId: 'bundled-local',
          providerModel: 'llama-3',
        },
      ],
    });

    // 2) Absent Gateway head emits gateway.routing.v1 with expectedRevisionId: null.
    gatewayReadMode = 'absent';
    await submitLocalBundle(user);
    await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
    const absentGwReq = publish.mock.calls[1]![0];
    checkPair(1, 1);
    const absentGwDoc = JSON.parse(absentGwReq.files['gateway/default.json']!);
    expect(absentGwDoc.requiredFeatures).toEqual(['gateway.routing.v1']);
    expect(absentGwDoc.logicalModels).toContainEqual(
      expect.objectContaining({
        id: 'bundled-tier',
        displayName: 'Bundled Tier',
        contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
      })
    );

    // 3) Removed Gateway head keeps the removal-head revision and emits gateway.routing.v1.
    gatewayReadMode = 'removed';
    await fill(screen.getByLabelText('Provider id'), 'removed-gw-local');
    await fill(screen.getByLabelText('Provider display name'), 'Removed GW Local');
    await user.click(screen.getByRole('button', { name: /Provider kind/ }));
    await user.click(
      within(await screen.findByRole('listbox')).getByRole('option', { name: 'local' })
    );
    await fill(screen.getByLabelText('Provider models'), 'llama-3');
    await fill(screen.getByLabelText('Default model'), 'llama-3');
    await fill(screen.getByLabelText('Add to model setup id (optional)'), 'restored-tier');
    await user.click(screen.getByRole('button', { name: 'Create provider profile' }));

    await waitFor(() => expect(publish).toHaveBeenCalledTimes(3));
    const removedGwReq = publish.mock.calls[2]![0];
    checkPair(2, 2);
    expect(JSON.parse(removedGwReq.files['gateway/default.json']!).requiredFeatures).toEqual([
      'gateway.routing.v1',
    ]);

    // 4) If another administrator removes `core` after preset review, a lost first reply followed
    //    by a 409 conflict on repeat still requires reviewing current state and MUST show the
    //    reviewed removal summary at the decision point before enabling Create.
    gatewayReadMode = 'live-preset';
    const staleBundleApply = publish;
    staleBundleApply
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(
        await coreFailure(409, 'config_revision_conflict', 'Gateway revision changed.')
      )
      .mockRejectedValueOnce(
        await coreFailure(409, 'config_revision_conflict', 'Gateway revision changed.')
      );
    const staleSwitch = await startCoreReplacement(user, fill);
    // Reverse ordering: guided setup on the same page starts an overlapping save for the same
    // provider whose reply drops while the preset replacement confirmation is still open.
    // The held setup prevents a competing write but keeps the reviewed confirmation.
    vi.mocked(client.operations['config.apply']).mockRejectedValueOnce(
      new TypeError('Failed to fetch')
    );
    await fill(screen.getByLabelText('Setup Provider id'), 'stale-preset-local');
    await user.click(screen.getByRole('switch', { name: 'Use a retained account slot' }));
    await user.click(screen.getByRole('button', { name: /Setup retained slot/ }));
    await user.click(
      within(await screen.findByRole('listbox')).getByRole('option', { name: 'Codex primary' })
    );
    await fill(screen.getByLabelText('Setup models'), 'gpt-5');
    await user.click(screen.getByRole('button', { name: 'Add subscription Provider' }));
    await screen.findByText(unknownOutcome.stalePreset);

    // Another administrator removes `core` before this admin confirms and submits.
    gatewayReadMode = 'core-removed';
    await user.click(staleSwitch);
    expect(screen.getByRole('button', { name: 'Create provider profile' })).toBeDisabled();
    expect(screen.getByText(unknownOutcome.stalePreset)).toBeVisible();
    expect(staleBundleApply).toHaveBeenCalledTimes(3);
    expect(staleSwitch).toBeChecked();

    // Leaving the overlapping guided setup unresolved lets the preserved reviewed bundle proceed.
    await leaveChange(user);
    await user.click(screen.getByRole('button', { name: 'Create provider profile' }));

    await waitFor(() => expect(staleBundleApply).toHaveBeenCalledTimes(4));
    checkPair(3, 3);
    const unanswered = structuredClone(staleBundleApply.mock.calls[3]![0]);
    // First reply lost -> repeat from the above-list notice returns 409 conflict.
    await repeatChange(user);
    await waitFor(() => expect(staleBundleApply).toHaveBeenCalledTimes(5));
    expect(staleBundleApply.mock.calls[4]![0].requestId).toBe(
      staleBundleApply.mock.calls[3]![0].requestId
    );
    expect(staleBundleApply.mock.calls[4]![0]).toEqual(unanswered);
    expect(previews).toHaveBeenCalledTimes(4);
    await screen.findByText(unknownOutcome.staleBundle);
    expect(screen.getByRole('button', { name: 'Create provider profile' })).toBeDisabled();
    await lookAgain(user);
    await screen.findByText(new RegExp('Gateway: revision ' + afterCoreRemovalRev));
    expect(screen.getByText(/stale-preset-local: Not created\./)).toBeVisible();
    expect(previews).toHaveBeenCalledTimes(4);
    expect(staleBundleApply).toHaveBeenCalledTimes(5);
    await leaveChange(user);
    expect(screen.getByLabelText('Provider id')).toHaveValue('stale-preset-local');
    expect(screen.getByLabelText('Add to model setup id (optional)')).toHaveValue('core');
    await user.click(screen.getByRole('button', { name: 'Create provider profile' }));
    await waitFor(() => expect(staleBundleApply).toHaveBeenCalledTimes(6));
    checkPair(4, 5);
    expect(staleBundleApply.mock.calls[5]![0].requestId).not.toBe(unanswered.requestId);
    await screen.findByRole('button', { name: 'Review current state' });
    const newProfileCard = screen
      .getByRole('heading', { name: 'New provider profile' })
      .closest('div')!;
    expect(
      within(newProfileCard).queryByRole('switch', {
        name: 'Replace preset routes for core with this single provider',
      })
    ).not.toBeInTheDocument();
    expect(
      within(newProfileCard).queryByRole('button', { name: 'Try again' })
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText('Provider id')).toHaveValue('stale-preset-local');
    expect(screen.getByLabelText('Add to model setup id (optional)')).toHaveValue('core');
    expect(screen.getByRole('button', { name: 'Create provider profile' })).toBeDisabled();

    // Editing only Provider display name (e.g. typing and deleting one space) must NOT clear the
    // conflict or unlock Create without reviewing the current state first.
    const displayNameField = screen.getByLabelText('Provider display name');
    await user.type(displayNameField, ' ');
    await user.type(displayNameField, '{backspace}');
    expect(screen.getByRole('button', { name: 'Review current state' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create provider profile' })).toBeDisabled();

    // Reviewing the current state shows the Gateway model removal right beside Create without
    // publishing anything, and pins the reviewed revision so a third head is never rebased silently.
    await user.click(screen.getByRole('button', { name: 'Review current state' }));
    expect(
      await screen.findByText(
        new RegExp(`Gateway revision ${afterCoreRemovalRev}: model setup "core" is not present`)
      )
    ).toBeVisible();
    expect(staleBundleApply).toHaveBeenCalledTimes(6);

    // Even if Gateway changes again before the admin submits after review, the commit pins
    // `afterCoreRemovalRev` (the reviewed revision) instead of re-reading the third head.
    gatewayReadMode = 'absent';
    await user.click(screen.getByRole('button', { name: 'Create provider profile' }));
    await waitFor(() => expect(staleBundleApply).toHaveBeenCalledTimes(7));
    checkPair(5, 6);
    expect(previews).toHaveBeenCalledTimes(6);
  });

  it('rejects provider ids that cannot form a writable redacted API-key profile', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    renderScreen(client);

    const id = await screen.findByLabelText('Provider id');
    await user.type(id, 'openrouter.ai');
    await user.type(screen.getByLabelText('Provider display name'), 'OpenRouter');
    await user.type(screen.getByLabelText('Provider models'), 'model-demo');
    await user.type(screen.getByLabelText('Default model'), 'model-demo');
    await user.type(screen.getByLabelText('Initial API key'), API_KEY);

    expect(
      screen.getByText(/Use 1–119 letters, numbers, underscores, or hyphens/)
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create provider profile' })).toBeDisabled();
    await user.clear(id);
    await user.type(id, 'foo-sk-demo');
    expect(screen.getByRole('button', { name: 'Create provider profile' })).toBeDisabled();
    await user.clear(id);
    await user.type(id, 'openrouter');
    expect(screen.getByLabelText('Initial API key')).toHaveValue('');
    expect(screen.getByRole('button', { name: createProvider })).toBeDisabled();
    await user.type(screen.getByLabelText('Initial API key'), API_KEY);
    expect(screen.getByRole('button', { name: 'Create provider profile' })).toBeEnabled();
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
  });

  it('keeps an inconclusive provider key save unanswered and clears the value', async () => {
    const user = userEvent.setup();
    const save = vi
      .fn()
      .mockRejectedValue(
        await coreFailure(409, 'provider_api_key_recovery_required', 'Recovery is required.')
      );
    const client = makeClient({ operations: { 'vault.provider-api-key-set': save } });
    const { queryClient } = renderScreen(client);
    const field = await screen.findByLabelText('Provider API key');
    await user.type(field, API_KEY);
    await user.click(screen.getByRole('button', { name: 'Save or Replace API key' }));
    expect(await screen.findByText(unknownOutcome.saveKey)).toBeVisible();
    expect(field).toHaveValue('');
    expect(document.body.textContent).not.toContain(API_KEY);
    expect(JSON.stringify([readSentChanges(client), queryClient.getQueriesData({})])).not.toContain(
      API_KEY
    );
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    expect(save).toHaveBeenCalledOnce();
  });

  it('submits a masked API key through vault.provider-api-key-set, clears immediately while pending, classifies dropped replies as uncertain, and never keeps it in query or rendered state', async () => {
    const user = userEvent.setup();
    let rejectPending!: (error: unknown) => void;
    const pendingSave = new Promise<never>((_resolve, reject) => {
      rejectPending = reject;
    });
    const setKeyMock = vi
      .fn()
      .mockReturnValueOnce(pendingSave)
      .mockResolvedValue({ providerId: 'provider_demo', configured: true });
    let reloadedAfterUncertain = false;
    const client = makeClient({
      operations: {
        'vault.provider-api-key-set': setKeyMock,
        'config.read': withGateway(async (key) => {
          const base = defaultProviderRead(key);
          if (
            reloadedAfterUncertain &&
            key.kind === 'provider' &&
            key.instanceId === 'provider_demo' &&
            base.providerKeyBinding
          ) {
            return {
              ...base,
              providerKeyBinding: {
                ...base.providerKeyBinding,
                materialVersion: 2,
              },
            };
          }
          return base;
        }),
      },
    });
    const { queryClient } = renderScreen(client);

    const keyField = await screen.findByLabelText('Provider API key');
    await user.type(keyField, API_KEY);
    await user.click(screen.getByRole('button', { name: 'Save or Replace API key' }));

    await waitFor(() =>
      expect(setKeyMock).toHaveBeenCalledWith(
        {
          providerId: 'provider_demo',
          expectedSecretRef: 'vault://vault_019f0000-0000-7000-8000-000000000001',
          apiKey: API_KEY,
        },
        { requestId: expect.any(String) }
      )
    );
    // While request is still in flight: password input is cleared immediately and absent from cache.
    expect(keyField).toHaveValue('');
    expect(document.body.textContent).not.toContain(API_KEY);
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((mutation) => ({ data: mutation.state.data, variables: mutation.state.variables }))
      )
    ).not.toContain(API_KEY);

    expect(JSON.stringify(readSentChanges(client))).not.toContain(API_KEY);
    await act(async () => rejectPending(new TypeError('Failed to fetch')));
    expect(await screen.findByText(unknownOutcome.saveKey)).toBeVisible();
    expect(screen.queryByRole('button', { name: repeatLabel })).toBeNull();
    expect(screen.queryByText(/API-key replacement failed/i)).toBeNull();
    expect(keyField).toBeDisabled();
    reloadedAfterUncertain = true;
    await lookAgain(user);
    expect(
      await screen.findByText(
        /Previous key: version 1 .*Current key: version 2 \(vault:\/\/vault_019f0000-0000-7000-8000-000000000001\)/i
      )
    ).toBeVisible();
    expect(screen.getByText(unknownOutcome.saveKey)).toBeVisible();
    expect(keyField).toBeDisabled();
    expect(setKeyMock).toHaveBeenCalledOnce();
    await leaveChange(user);
    await waitFor(() => expect(keyField).toBeEnabled());

    await user.type(keyField, API_KEY);
    await user.click(screen.getByRole('button', { name: 'Save or Replace API key' }));
    expect(await screen.findByText('API key saved.')).toBeVisible();
    expect(keyField).toHaveValue('');
    expect(document.body.textContent).not.toContain(API_KEY);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .findAll()
          .map((query) => query.queryKey)
      )
    ).not.toContain(API_KEY);
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((mutation) => ({ data: mutation.state.data, variables: mutation.state.variables }))
      )
    ).not.toContain(API_KEY);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .findAll()
          .map((query) => query.state.data)
      )
    ).not.toContain(API_KEY);
    expect(screen.queryByRole('button', { name: 'Remove API key' })).not.toBeInTheDocument();
    expect('clearProviderApiKey' in client.app).toBe(false);
  });

  it('requires a reload when the provider changes before saving the API key', async () => {
    const user = userEvent.setup();
    const providerId = 'provider_demo';
    const original = 'vault://vault_019f0000-0000-7000-8000-000000000001';
    const other = 'vault://vault_019f0000-0000-7000-8000-000000000002';
    let secretRef = original;
    const read = withGateway(async (key) =>
      configRead(key, REV_PROVIDER, {
        schemaVersion: 2,
        id: providerId,
        displayName: 'Demo provider',
        kind: 'custom',
        models: ['gpt-demo'],
        credentialSource: { kind: 'vault-key', secretRef },
      })
    );
    const conflict =
      'The secret reference for provider "provider_demo" changed. Reload the provider before saving the API key.';
    const save = vi
      .fn()
      .mockRejectedValueOnce(await coreFailure(409, 'provider_api_key_reference_changed', conflict))
      .mockResolvedValue({ providerId, configured: true });
    const client = makeClient({
      operations: {
        'config.read': read,
        'vault.provider-api-key-set': save,
      },
    });
    renderScreen(client);
    const input = await screen.findByLabelText('Provider API key');
    const submit = () =>
      user.click(screen.getByRole('button', { name: 'Save or Replace API key' }));
    await user.type(input, API_KEY);
    secretRef = other;
    await submit();
    expect(await screen.findByText(conflict)).toBeVisible();
    expect(save.mock.calls.at(-1)![0].expectedSecretRef).toBe(original);
    expect(input).toHaveValue('');
    expect(input).toBeDisabled();
    expect(document.body.textContent).not.toContain(other);
    await user.click(screen.getByRole('button', { name: 'Reload provider' }));
    await waitFor(() => expect(input).toBeEnabled());
    await user.type(input, API_KEY);
    await submit();
    expect(await screen.findByText('API key saved.')).toBeVisible();
    expect(save.mock.calls.at(-1)![0].expectedSecretRef).toBe(other);
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
  });

  it('reports a removed provider API-key reference without mutating the provider configuration', async () => {
    const user = userEvent.setup();
    const providerApiKeySet = vi
      .fn()
      .mockRejectedValue(
        await coreFailure(
          409,
          'provider_api_key_reference_removed',
          'This provider API-key Vault reference was removed and cannot be reused. Assign a new secretRef on the provider profile and save the key again.'
        )
      );
    const configApply = vi.fn();
    const client = makeClient({
      operations: {
        'vault.provider-api-key-set': providerApiKeySet,
        'config.apply': configApply,
      },
    });
    renderScreen(client);

    const keyField = await screen.findByLabelText('Provider API key');
    await user.type(keyField, API_KEY);
    await user.click(screen.getByRole('button', { name: 'Save or Replace API key' }));

    expect(
      await screen.findByText(/vault reference for provider provider_demo was removed/i)
    ).toBeVisible();
    expect(keyField).toHaveValue('');
    expect(keyField).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save as a new key' })).not.toBeInTheDocument();
    expect(configApply).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(API_KEY);
  });

  const keylessDoc = {
    schemaVersion: 2,
    id: 'provider_demo',
    displayName: 'Demo provider',
    kind: 'custom',
    vendor: 'openrouter',
    baseUrl: 'https://openrouter.example/v1',
    models: ['gpt-demo', 'gpt-backup'],
    defaultModel: 'gpt-demo',
    modelMetadata: {
      'gpt-demo': { limit: { context: 131_072, output: 8_192 } },
    },
    credentialSource: { kind: 'none' },
  };

  it('allows a new key at the latest provider revision after leaving an unanswered save', async () => {
    const user = userEvent.setup();
    let revision = REV_PROVIDER;
    const apply = vi.fn().mockRejectedValue(new TypeError('Lost reply'));
    const read = vi.fn(async (key: ConfigEntityKey) => configRead(key, revision, keylessDoc));
    const client = makeClient({
      operations: { 'config.read': withGateway(read), 'config.apply': apply },
    });
    const { queryClient } = renderScreen(client);
    const save = async (turn: number) => {
      const field = await screen.findByLabelText('Provider API key');
      await waitFor(() => expect(field).toBeEnabled());
      const value = 'fixture-' + turn;
      await user.type(field, value);
      await user.click(screen.getByRole('button', { name: 'Save or Replace API key' }));
      await waitFor(() => expect(apply.mock.calls.length).toBe(turn));
      expect(field).toHaveValue('');
      expect(document.body.textContent?.includes(value)).toBe(false);
      const request = apply.mock.calls[turn - 1]![0];
      expect(request.initialProviderApiKey === value).toBe(true);
      expect(request.expectedReadSet).toEqual(baseSet(revision));
      expect(request.requestId).toEqual(expect.any(String));
      return request.requestId;
    };
    const id = await save(1);
    await leaveChange(user);
    revision = REV_2;
    const before = read.mock.calls.length;
    await act(() =>
      queryClient.invalidateQueries({
        queryKey: [...settingsKeys.aiInterface, 'provider-source', 'provider_demo'],
      })
    );
    expect(read.mock.calls.length).toBeGreaterThan(before);
    expect(apply.mock.calls.length).toBe(1);
    expect(await save(2)).not.toEqual(id);
  });

  it('adds a first API key to a keyless API-key provider card via one config.apply preserving other fields and clearing the input before send', async () => {
    const user = userEvent.setup();
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'provider_demo',
    };
    let resolveApply!: (value: ReturnType<typeof configApplyResult>) => void;
    const applyPending = new Promise<ReturnType<typeof configApplyResult>>((resolve) => {
      resolveApply = resolve;
    });
    const configApply = vi.fn().mockReturnValueOnce(applyPending);
    const providerApiKeySet = vi.fn();
    const client = makeClient({
      operations: {
        'config.read': withGateway(async (key) => configRead(key, REV_PROVIDER, keylessDoc)),
        'config.apply': configApply,
        'vault.provider-api-key-set': providerApiKeySet,
      },
    });
    const { queryClient } = renderScreen(client);

    const keyField = await screen.findByLabelText('Provider API key');
    await user.type(keyField, API_KEY);
    await user.click(screen.getByRole('button', { name: 'Save or Replace API key' }));

    await waitFor(() => expect(configApply).toHaveBeenCalledTimes(1));
    expect(keyField).toHaveValue('');
    expect(providerApiKeySet).not.toHaveBeenCalled();
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state.variables)
      )
    ).not.toContain(API_KEY);
    expect(document.body.textContent).not.toContain(API_KEY);

    const sent = configApply.mock.calls[0]![0];
    expect(sent).toMatchObject({
      key: providerKey,
      expectedReadSet: baseSet(REV_PROVIDER),
      remove: false,
      initialProviderApiKey: API_KEY,
    });
    expect(sent.text).not.toContain(API_KEY);
    const parsedSent = JSON.parse(sent.text!) as Record<string, unknown>;
    const { credentialSource: _beforeCred, ...expectedPreserved } = keylessDoc;
    const { credentialSource: sentCred, ...actualPreserved } = parsedSent;
    expect(actualPreserved).toEqual(expectedPreserved);
    expect(sentCred).toEqual({
      kind: 'vault-key',
      secretRef: expect.stringMatching(
        /^vault:\/\/vault_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      ),
    });

    await act(async () => {
      resolveApply(configApplyResult(providerKey, REV_2));
    });
    expect(await screen.findByText('API key saved.')).toBeVisible();
  });

  it.each([
    'slow then failed then reloaded read after first commit',
    'older keyless read started before commit ignored after commit',
    'confirmed repeat from notice finishes only after post-commit read',
    'cancelled post-commit read returning late cannot open card when reload fails',
  ] as const)(
    'finishes a provider key commit only after a read started after commit succeeds (%s)',
    async (scenario) => {
      const user = userEvent.setup();
      const providerKey: ConfigEntityKey = {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'provider',
        instanceId: 'provider_demo',
      };
      const baseDoc = {
        schemaVersion: 2,
        id: 'provider_demo',
        displayName: 'Demo provider',
        kind: 'custom',
        models: ['gpt-demo'],
        defaultModel: 'gpt-demo',
      };
      let committedSecretRef: string | null = null;
      let holdPostCommitReads = true;
      let releaseOlderRead: (() => void) | null = null;
      let holdNextPreCommitRead = false;
      let postCommitReadCount = 0;
      const postCommitHandles: Array<{
        readonly id: number;
        readonly resolve: (outcome: 'ok' | 'fail') => void;
      }> = [];

      const keylessRead = (key: ConfigEntityKey) =>
        configRead(key, REV_PROVIDER, { ...baseDoc, credentialSource: { kind: 'none' } });
      const keyBackedRead = (key: ConfigEntityKey) =>
        configRead(key, REV_2, {
          ...baseDoc,
          credentialSource: { kind: 'vault-key', secretRef: committedSecretRef! },
        });

      const configReadMock = withGateway(async (key) => {
        if (!committedSecretRef) {
          if (holdNextPreCommitRead) {
            holdNextPreCommitRead = false;
            await new Promise<void>((resolve) => {
              releaseOlderRead = resolve;
            });
          }
          return keylessRead(key);
        }
        postCommitReadCount += 1;
        const readId = postCommitReadCount;
        if (holdPostCommitReads) {
          const outcome = await new Promise<'ok' | 'fail'>((resolve) => {
            postCommitHandles.push({ id: readId, resolve });
          });
          if (outcome === 'fail') throw new Error('Provider read failed after commit');
          return keyBackedRead(key);
        }
        return keyBackedRead(key);
      });

      const commitFirstKey = async (input: { text?: string | null }) => {
        const parsed = JSON.parse(input.text!) as {
          credentialSource: { kind: 'vault-key'; secretRef: string };
        };
        committedSecretRef = parsed.credentialSource.secretRef;
        return configApplyResult(providerKey, REV_2, {
          replayed:
            scenario === 'confirmed repeat from notice finishes only after post-commit read',
        });
      };

      const configApply =
        scenario === 'confirmed repeat from notice finishes only after post-commit read'
          ? vi
              .fn()
              .mockRejectedValueOnce(new TypeError('Failed to fetch'))
              .mockImplementationOnce(commitFirstKey)
          : vi.fn().mockImplementation(commitFirstKey);

      const providerApiKeySet = vi
        .fn()
        .mockResolvedValue({ configured: true, providerId: 'provider_demo' });

      const client = makeClient({
        operations: {
          'config.read': configReadMock,
          'config.apply': configApply,
          'vault.provider-api-key-set': providerApiKeySet,
        },
      });
      const { queryClient } = renderScreen(client);
      const demoCard = await screen.findByRole('region', { name: 'Demo provider' });
      const initialField = await within(demoCard).findByLabelText('Provider API key');
      await user.type(initialField, API_KEY);

      if (scenario === 'older keyless read started before commit ignored after commit') {
        holdNextPreCommitRead = true;
        void queryClient.invalidateQueries({
          queryKey: [...settingsKeys.aiInterface, 'provider-source', 'provider_demo'],
        });
        await waitFor(() => expect(releaseOlderRead).not.toBeNull());
      }

      const rotatedKey = ['rotated', 'provider', 'key', 'value'].join('-');
      await user.click(within(demoCard).getByRole('button', { name: 'Save or Replace API key' }));

      if (scenario === 'confirmed repeat from notice finishes only after post-commit read') {
        await waitFor(() => expect(configApply).toHaveBeenCalledTimes(1));
        const first = structuredClone(configApply.mock.calls[0]);
        await user.type(await screen.findByLabelText(repeatKey), API_KEY);
        await repeatChange(user);
        await waitFor(() => expect(configApply.mock.calls).toEqual([first, first]));
      } else {
        await waitFor(() => expect(configApply).toHaveBeenCalledTimes(1));
      }
      expect(committedSecretRef).toBeTruthy();

      // Until a read started after commit succeeds, field and Save button are closed and Reload provider is present.
      await waitFor(() => expect(postCommitHandles.length).toBeGreaterThan(0));
      expect(within(demoCard).queryByLabelText('Provider API key')).not.toBeInTheDocument();
      expect(
        within(demoCard).queryByRole('button', { name: 'Save or Replace API key' })
      ).not.toBeInTheDocument();
      expect(within(demoCard).getByText(/Loading updated provider configuration/i)).toBeVisible();
      expect(within(demoCard).getByRole('button', { name: 'Reload provider' })).toBeEnabled();
      expect(providerApiKeySet).not.toHaveBeenCalled();

      if (scenario === 'slow then failed then reloaded read after first commit') {
        await act(async () => {
          const handles = postCommitHandles.splice(0, postCommitHandles.length);
          for (const handle of handles) handle.resolve('fail');
        });
        expect(
          await within(demoCard).findByText(/Could not read the updated provider configuration/i)
        ).toBeVisible();
        expect(within(demoCard).queryByLabelText('Provider API key')).not.toBeInTheDocument();
        expect(
          within(demoCard).queryByRole('button', { name: 'Save or Replace API key' })
        ).not.toBeInTheDocument();
        expect(providerApiKeySet).not.toHaveBeenCalled();

        holdPostCommitReads = false;
        await user.click(within(demoCard).getByRole('button', { name: 'Reload provider' }));
      } else if (
        scenario === 'cancelled post-commit read returning late cannot open card when reload fails'
      ) {
        // Settle any extra pre-click invalidation read from the previous query key, leaving only named read A pending.
        await act(async () => {
          await Promise.resolve();
        });
        const readA = postCommitHandles.at(-1)!;
        const preClickExtras = postCommitHandles.filter((h) => h.id !== readA.id);
        if (preClickExtras.length > 0) {
          await act(async () => {
            for (const extra of preClickExtras) extra.resolve('ok');
          });
        }
        expect(within(demoCard).queryByLabelText('Provider API key')).not.toBeInTheDocument();
        expect(within(demoCard).getByText(/Loading updated provider configuration/i)).toBeVisible();

        // Record count at the Reload press and require a fresh read B strictly after the press.
        const countBeforeReloadB = postCommitReadCount;
        await user.click(within(demoCard).getByRole('button', { name: 'Reload provider' }));
        await waitFor(() => expect(postCommitReadCount).toBe(countBeforeReloadB + 1));
        const readB = postCommitHandles.at(-1)!;
        expect(readB.id).toBeGreaterThan(readA.id);

        // Resolve A by its own handle with keyed R2 while B is still pending: card must stay closed.
        await act(async () => {
          readA.resolve('ok');
        });
        expect(within(demoCard).queryByLabelText('Provider API key')).not.toBeInTheDocument();
        expect(
          within(demoCard).queryByRole('button', { name: 'Save or Replace API key' })
        ).not.toBeInTheDocument();
        expect(within(demoCard).getByText(/Loading updated provider configuration/i)).toBeVisible();
        expect(configApply).toHaveBeenCalledTimes(1);
        expect(providerApiKeySet).not.toHaveBeenCalled();

        // Fail B by its own handle: failure and Reload shown, card still closed.
        await act(async () => {
          readB.resolve('fail');
        });
        expect(
          await within(demoCard).findByText(/Could not read the updated provider configuration/i)
        ).toBeVisible();
        expect(within(demoCard).queryByLabelText('Provider API key')).not.toBeInTheDocument();
        expect(
          within(demoCard).queryByRole('button', { name: 'Save or Replace API key' })
        ).not.toBeInTheDocument();
        expect(configApply).toHaveBeenCalledTimes(1);
        expect(providerApiKeySet).not.toHaveBeenCalled();

        // Further Reload starts fresh read C (count rises again) and succeeds with R2.
        const countBeforeReloadC = postCommitReadCount;
        await user.click(within(demoCard).getByRole('button', { name: 'Reload provider' }));
        await waitFor(() => expect(postCommitReadCount).toBe(countBeforeReloadC + 1));
        const readC = postCommitHandles.at(-1)!;
        expect(readC.id).toBeGreaterThan(readB.id);
        await act(async () => {
          readC.resolve('ok');
        });
      } else if (scenario === 'older keyless read started before commit ignored after commit') {
        // Resolve the older keyless read that started before commit; it must be ignored.
        await act(async () => {
          releaseOlderRead?.();
          releaseOlderRead = null;
        });
        expect(within(demoCard).queryByLabelText('Provider API key')).not.toBeInTheDocument();
        expect(within(demoCard).getByText(/Loading updated provider configuration/i)).toBeVisible();
        expect(configApply).toHaveBeenCalledTimes(1);
        expect(providerApiKeySet).not.toHaveBeenCalled();

        // Now resolve the read started after commit with the new vault-key reference.
        holdPostCommitReads = false;
        await act(async () => {
          const handles = postCommitHandles.splice(0, postCommitHandles.length);
          for (const handle of handles) handle.resolve('ok');
        });
      } else {
        holdPostCommitReads = false;
        await act(async () => {
          const handles = postCommitHandles.splice(0, postCommitHandles.length);
          for (const handle of handles) handle.resolve('ok');
        });
      }

      // After the post-commit read succeeds, the field opens for vault-key replacement and sends only on press.
      const reopenedField = await within(demoCard).findByLabelText('Provider API key');
      expect(reopenedField).toBeEnabled();
      expect(reopenedField).toHaveValue('');
      expect(providerApiKeySet).not.toHaveBeenCalled();

      await user.type(reopenedField, rotatedKey);
      expect(providerApiKeySet).not.toHaveBeenCalled();
      await user.click(within(demoCard).getByRole('button', { name: 'Save or Replace API key' }));
      await waitFor(() => expect(providerApiKeySet).toHaveBeenCalledTimes(1));
      expect(providerApiKeySet).toHaveBeenCalledWith(
        {
          providerId: 'provider_demo',
          expectedSecretRef: committedSecretRef,
          apiKey: rotatedKey,
        },
        { requestId: expect.any(String) }
      );
      expect(configApply).toHaveBeenCalledTimes(
        scenario === 'confirmed repeat from notice finishes only after post-commit read' ? 2 : 1
      );
    }
  );

  it.each([
    'models-only refresh keeps typed key and draft on same reference',
    'other reference on refresh clears typed key and draft with notice and sends nothing',
    'removed provider on refresh states removed with no key field',
    'keyless foreign edit without client refresh conflicts on old revision, drops key, and offers Reload',
    'ordinary keyless refresh keeps typed key until Save is pressed',
  ] as const)(
    'binds typed provider key edits to the shown reference across later refreshes (%s)',
    async (scenario) => {
      const user = userEvent.setup();
      const providerKey: ConfigEntityKey = {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'provider',
        instanceId: 'provider_demo',
      };
      const baseDoc = {
        schemaVersion: 2,
        id: 'provider_demo',
        displayName: 'Demo provider',
        kind: 'custom',
        models: ['gpt-demo'],
        defaultModel: 'gpt-demo',
      };
      const rev3 = `sha256:${'3'.repeat(64)}`;
      const otherRef = 'vault://vault_019f0000-0000-7000-8000-000000000033';
      let committedSecretRef: string | null = null;
      let serverRevision: string = REV_PROVIDER;
      let phase: 'initial' | 'after-commit' | 'later' = 'initial';

      const configReadMock = withGateway(async (key) => {
        if (phase === 'initial') {
          return configRead(key, serverRevision, {
            ...baseDoc,
            credentialSource: { kind: 'none' },
          });
        }
        if (phase === 'after-commit') {
          return configRead(key, REV_2, {
            ...baseDoc,
            credentialSource: { kind: 'vault-key', secretRef: committedSecretRef! },
          });
        }
        if (scenario === 'models-only refresh keeps typed key and draft on same reference') {
          return configRead(key, rev3, {
            ...baseDoc,
            models: ['gpt-demo', 'gpt-next'],
            credentialSource: { kind: 'vault-key', secretRef: committedSecretRef! },
          });
        }
        if (
          scenario ===
          'other reference on refresh clears typed key and draft with notice and sends nothing'
        ) {
          return configRead(key, rev3, {
            ...baseDoc,
            credentialSource: { kind: 'vault-key', secretRef: otherRef },
          });
        }
        if (scenario === 'removed provider on refresh states removed with no key field') {
          return {
            key,
            targetGeneration: TARGET_GEN,
            readSet: baseSet(rev3),
            currentRevisionId: rev3,
            selectedRevision: makeRevision(key, rev3, true),
            document: null,
          };
        }
        return configRead(key, serverRevision, {
          ...baseDoc,
          models: serverRevision === rev3 ? ['gpt-demo', 'gpt-foreign'] : ['gpt-demo'],
          credentialSource: { kind: 'none' },
        });
      });

      const configApply = vi
        .fn()
        .mockImplementation(
          async (input: {
            text?: string | null;
            expectedReadSet?: { expectedRevision?: string | null };
          }) => {
            if (input.expectedReadSet?.expectedRevision !== serverRevision) {
              throw await coreFailure(
                409,
                'config_revision_conflict',
                'The configuration revision changed.'
              );
            }
            const parsed = JSON.parse(input.text!) as {
              credentialSource: { kind: 'vault-key'; secretRef: string };
            };
            committedSecretRef = parsed.credentialSource.secretRef;
            serverRevision = REV_2;
            phase = 'after-commit';
            return configApplyResult(providerKey, REV_2);
          }
        );
      const providerApiKeySet = vi
        .fn()
        .mockResolvedValue({ configured: true, providerId: 'provider_demo' });
      const client = makeClient({
        operations: {
          'config.read': configReadMock,
          'config.apply': configApply,
          'vault.provider-api-key-set': providerApiKeySet,
        },
      });
      const { queryClient } = renderScreen(client);
      const demoCard = await screen.findByRole('region', { name: 'Demo provider' });
      const invalidateProvider = () =>
        act(async () => {
          await queryClient.invalidateQueries({
            queryKey: [...settingsKeys.aiInterface, 'provider-source', 'provider_demo'],
          });
        });

      if (
        scenario === 'ordinary keyless refresh keeps typed key until Save is pressed' ||
        scenario ===
          'keyless foreign edit without client refresh conflicts on old revision, drops key, and offers Reload'
      ) {
        const keyField = await within(demoCard).findByLabelText('Provider API key');
        await user.type(keyField, API_KEY);

        if (
          scenario ===
          'keyless foreign edit without client refresh conflicts on old revision, drops key, and offers Reload'
        ) {
          // Another administrator moves the server head to R3 with NO client read or invalidation.
          serverRevision = rev3;
          phase = 'later';
        } else {
          // Ordinary refresh returns the same R1 revision; typed key and draft stay.
          await invalidateProvider();
          expect(keyField).toHaveValue(API_KEY);
        }
        expect(configApply).not.toHaveBeenCalled();

        await user.click(within(demoCard).getByRole('button', { name: 'Save or Replace API key' }));
        await waitFor(() => expect(configApply).toHaveBeenCalledTimes(1));
        expect(configApply.mock.calls[0]![0].expectedReadSet).toEqual(baseSet(REV_PROVIDER));
        expect(keyField).toHaveValue('');

        if (
          scenario ===
          'keyless foreign edit without client refresh conflicts on old revision, drops key, and offers Reload'
        ) {
          expect(
            await within(demoCard).findByText('The configuration changed. Load it again.')
          ).toBeVisible();
          const reloadBtn = within(demoCard).getByRole('button', { name: 'Reload provider' });
          expect(reloadBtn).toBeEnabled();
          await user.click(reloadBtn);
          await waitFor(() => expect(keyField).toBeEnabled());
        } else {
          expect(await within(demoCard).findByLabelText('Provider API key')).toBeEnabled();
        }
        expect(providerApiKeySet).not.toHaveBeenCalled();
        return;
      }

      // First commit gives the provider a Vault key and finishes via its post-commit read.
      const initialField = await within(demoCard).findByLabelText('Provider API key');
      await user.type(initialField, API_KEY);
      await user.click(within(demoCard).getByRole('button', { name: 'Save or Replace API key' }));
      await waitFor(() => expect(configApply).toHaveBeenCalledTimes(1));
      const keyField = await within(demoCard).findByLabelText('Provider API key');
      expect(keyField).toHaveValue('');
      expect(committedSecretRef).toBeTruthy();

      const nextKey = ['replacement', 'key', 'value'].join('-');
      await user.type(keyField, nextKey);
      expect(providerApiKeySet).not.toHaveBeenCalled();

      phase = 'later';
      await invalidateProvider();

      if (scenario === 'models-only refresh keeps typed key and draft on same reference') {
        expect(keyField).toHaveValue(nextKey);
        expect(providerApiKeySet).not.toHaveBeenCalled();
        await user.click(within(demoCard).getByRole('button', { name: 'Save or Replace API key' }));
        await waitFor(() => expect(providerApiKeySet).toHaveBeenCalledTimes(1));
        expect(providerApiKeySet).toHaveBeenCalledWith(
          {
            providerId: 'provider_demo',
            expectedSecretRef: committedSecretRef,
            apiKey: nextKey,
          },
          { requestId: expect.any(String) }
        );
        expect(configApply).toHaveBeenCalledTimes(1);
      } else if (
        scenario ===
        'other reference on refresh clears typed key and draft with notice and sends nothing'
      ) {
        await waitFor(() => expect(keyField).toHaveValue(''));
        expect(
          await within(demoCard).findByText(/API-key reference changed.*typed key was cleared/i)
        ).toBeVisible();
        expect(providerApiKeySet).not.toHaveBeenCalled();
        expect(configApply).toHaveBeenCalledTimes(1);

        const freshKey = ['fresh', 'other', 'ref', 'key'].join('-');
        await user.type(keyField, freshKey);
        expect(providerApiKeySet).not.toHaveBeenCalled();
        await user.click(within(demoCard).getByRole('button', { name: 'Save or Replace API key' }));
        await waitFor(() => expect(providerApiKeySet).toHaveBeenCalledTimes(1));
        expect(providerApiKeySet).toHaveBeenCalledWith(
          {
            providerId: 'provider_demo',
            expectedSecretRef: otherRef,
            apiKey: freshKey,
          },
          { requestId: expect.any(String) }
        );
        expect(configApply).toHaveBeenCalledTimes(1);
      } else {
        expect(
          await within(demoCard).findByText(/Provider provider_demo was removed/i)
        ).toBeVisible();
        expect(within(demoCard).queryByLabelText('Provider API key')).not.toBeInTheDocument();
        expect(
          within(demoCard).queryByRole('button', { name: 'Save or Replace API key' })
        ).not.toBeInTheDocument();
        expect(providerApiKeySet).not.toHaveBeenCalled();
        expect(configApply).toHaveBeenCalledTimes(1);
      }
    }
  );

  it('recreates a previously removed key-backed provider profile using its observed removal revision and initialProviderApiKey', async () => {
    const user = userEvent.setup();
    const removedRev = `sha256:${'8'.repeat(64)}`;
    const recreatedKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'removed-provider',
    };
    const configApply = vi.fn().mockResolvedValue(configApplyResult(recreatedKey, REV_2));
    const client = makeClient({
      operations: {
        'config.read': withGateway(async (key) => {
          if (key.kind === 'provider' && key.instanceId === 'removed-provider') {
            return {
              key,
              targetGeneration: TARGET_GEN,
              readSet: baseSet(removedRev),
              currentRevisionId: removedRev,
              selectedRevision: makeRevision(key, removedRev, true),
              document: null,
            };
          }
          return configRead(key, null, null);
        }),
        'config.apply': configApply,
      },
    });
    renderScreen(client);

    await user.click(await screen.findByText('Add a Provider profile manually'));
    await user.type(screen.getByLabelText('Provider id'), 'removed-provider');
    await user.type(screen.getByLabelText('Provider display name'), 'Recreated Provider');
    await user.type(screen.getByLabelText('Vendor'), 'openrouter');
    await user.type(screen.getByLabelText('Base URL'), 'https://openrouter.example/v1');
    await user.type(screen.getByLabelText('Provider models'), 'openai/gpt-5.1');
    await user.type(screen.getByLabelText('Default model'), 'openai/gpt-5.1');
    const initialKeyInput = screen.getByLabelText('Initial API key');
    await user.type(initialKeyInput, API_KEY);
    await user.click(screen.getByRole('button', { name: 'Create provider profile' }));

    await waitFor(() => expect(configApply).toHaveBeenCalledTimes(1));
    expect(initialKeyInput).toHaveValue('');
    const sent = configApply.mock.calls[0]![0];
    expect(sent).toMatchObject({
      key: recreatedKey,
      expectedReadSet: baseSet(removedRev),
      remove: false,
      initialProviderApiKey: API_KEY,
    });
    expect(JSON.parse(sent.text!).credentialSource).toEqual({
      kind: 'vault-key',
      secretRef: expect.stringMatching(
        /^vault:\/\/vault_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      ),
    });
    expect(await screen.findByText(new RegExp(`Provider saved.*${REV_2}`))).toBeVisible();
  });

  it('surfaces non-blocking Worker model metadata warnings returned at Web route save', async () => {
    const user = userEvent.setup();
    const warning = {
      path: 'logicalModels[0]',
      key: 'modalities',
      message:
        'Model provider_demo/gpt-demo declares modalities.input (image) without "text"; the Assistant can use it, but a Worker cannot start with it.',
    };
    const gatewayKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const gatewayDoc = {
      schemaVersion: 1,
      enabled: true,
      requiredFeatures: ['openkit.gateway-routing.v1'],
      defaultLogicalModelId: 'tier',
      logicalModels: [
        {
          id: 'tier',
          displayName: 'Tier',
          contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
          routes: [
            {
              id: 'primary',
              providerProfileId: 'provider_demo',
              providerModel: 'gpt-demo',
            },
          ],
        },
      ],
    };
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
        'config.read': vi.fn().mockResolvedValue(configRead(gatewayKey, REV_1, gatewayDoc)),
        'config.validate': vi.fn().mockResolvedValue({
          valid: true,
          key: gatewayKey,
          targetGeneration: TARGET_GEN,
          documentDigest: REV_2,
          warnings: [warning],
          horizons: [{ fieldPath: 'logicalModels', horizon: 'turn-admission' }],
          unavailableDependents: [],
          widening: false,
          nonLockoutOk: true,
          errors: [],
        }),
        'config.apply': vi
          .fn()
          .mockResolvedValue(configApplyResult(gatewayKey, REV_2, { warnings: [warning] })),
      },
    });
    renderScreen(client);
    await user.click(await screen.findByRole('button', { name: 'Edit route' }));
    await user.click(await screen.findByRole('button', { name: 'Save routes' }));
    expect(await screen.findByText(`Saved revision: ${REV_2}`)).toBeVisible();
    const notice = await screen.findByText(`${warning.path}: ${warning.message}`);
    expect(notice).toBeVisible();
    expect(notice.closest('[data-variant="notice"]')).toHaveAttribute('role', 'status');
  });

  it('names missing limit.context on an unavailable route whose model detail has unknown context', async () => {
    const missingContextDiagnostics = {
      ...DIAGNOSTICS,
      gateway: {
        ...DIAGNOSTICS.gateway,
        defaultModelId: 'local-chat',
        models: [
          {
            id: 'local-chat',
            displayName: 'Local Chat',
            capabilities: [],
            routing: { strategy: 'order' as const },
            routes: [
              {
                id: 'primary',
                providerProfileId: 'provider_local',
                providerModel: 'local/no-context',
                available: false,
                unavailableReason: 'provider_not_dispatchable' as const,
              },
            ],
          },
        ],
      },
      providers: {
        ...DIAGNOSTICS.providers,
        registry: [
          {
            id: 'provider_local',
            displayName: 'Local Custom',
            kind: 'local' as const,
            gatewayCapabilities: {
              chatCompletions: 'native' as const,
              responses: 'unsupported' as const,
            },
            models: ['local/no-context'],
            defaultModel: 'local/no-context',
            readiness: { status: 'ready' as const, message: null, checkedAt: TIMESTAMP },
            modelDetails: [
              {
                id: 'local/no-context',
                context: { value: null, source: null },
                output: { value: null, source: null },
                inputModalities: { value: null, source: null },
                outputModalities: { value: null, source: null },
                reasoning: { value: null, source: null },
                reasoningEffortLevels: { value: null, source: null },
                cost: {
                  input: { value: null, source: null },
                  output: { value: null, source: null },
                  cache_read: { value: null, source: null },
                  cache_write: { value: null, source: null },
                },
              },
            ],
          },
        ],
      },
    };
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(missingContextDiagnostics),
      },
    });
    renderScreen(client);
    expect(
      await screen.findByText('unavailable: context limit (limit.context) unknown')
    ).toBeVisible();
  });

  it('does not refetch the account inventory in a loop after login status becomes terminal', async () => {
    const listAccounts = vi
      .fn()
      .mockImplementation(
        ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
          Promise.resolve({
            accounts: providerId === 'openai-codex' ? [PENDING_ACCOUNT] : [],
          })
      );
    const getAccountStatus = vi.fn().mockResolvedValue(LOGGED_IN_ACCOUNT);
    const client = makeClient({
      operations: {
        'provider-subscription.account-list': listAccounts,
        'provider-subscription.account-status': getAccountStatus,
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      renderScreen(client);
      for (let step = 0; step < 20; step += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        if (
          screen.queryByRole('region', { name: 'OpenAI Codex' }) &&
          getAccountStatus.mock.calls.length > 0
        ) {
          break;
        }
      }
      const codex = screen.getByRole('region', { name: 'OpenAI Codex' });
      expect(getAccountStatus).toHaveBeenCalledWith({
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      const settled = listAccounts.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(listAccounts.mock.calls.length).toBe(settled);
      expect(within(codex).queryByRole('button', { name: 'Start login' })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps quota refresh and login reachable while secondary account controls stay collapsed', async () => {
    const user = userEvent.setup();
    const client = makeClient();
    renderScreen(client);

    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    expect(within(codex).getByRole('button', { name: 'Refresh quota' })).toBeInTheDocument();
    expect(within(codex).getByRole('button', { name: 'Start login' })).toBeInTheDocument();
    expect(
      within(codex).queryByRole('meter', { name: 'Primary remaining 59.6%' })
    ).not.toBeInTheDocument();
    const settings = within(codex).getByText('Account settings').closest('details');
    const createSlot = within(codex).getByText('Add account slot').closest('details');
    expect(settings).not.toBeNull();
    expect(createSlot).not.toBeNull();
    expect(settings?.open).toBe(false);
    expect(createSlot?.open).toBe(false);
    await user.click(within(codex).getByText('Account settings'));
    expect(settings?.open).toBe(true);
    expect(within(codex).getByRole('button', { name: 'Remove account' })).toBeInTheDocument();
    await user.click(within(codex).getByText('Add account slot'));
    expect(createSlot?.open).toBe(true);
    expect(within(codex).getByRole('textbox', { name: 'Account slot id' })).toBeInTheDocument();
  });

  it('formats remaining percents without rounding tiny or near-full values to 0 or 100', async () => {
    const client = makeConnectedClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts: providerId === 'openai-codex' ? [LOGGED_IN_ACCOUNT] : [],
              })
          ),
        'provider-subscription.account-quota': vi.fn().mockResolvedValue({
          ...CODEX_QUOTA,
          windows: [
            { id: 'primary', remainingPercent: 99.996 },
            { id: 'secondary', remainingPercent: 0.004, usedPercent: 7.1 },
            { id: 'usage-only', usedPercent: 7.1 },
          ],
        }),
      },
    });
    renderScreen(client);

    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    expect(within(codex).getByText('Primary >99.99% remaining')).toBeInTheDocument();
    expect(within(codex).getByText('Secondary <0.01% remaining')).toBeInTheDocument();
    expect(
      within(codex).getByRole('meter', { name: 'Primary remaining >99.99%' })
    ).toBeInTheDocument();
    expect(
      within(codex).getByRole('meter', { name: 'Secondary remaining <0.01%' })
    ).toBeInTheDocument();
    expect(within(codex).getByText('7.1% used')).toBeInTheDocument();
    expect(within(codex).queryByText(/92\.9/)).not.toBeInTheDocument();
  });

  it('shows unknown usage with reset and last checked when xAI omits credit percent', async () => {
    const client = makeConnectedClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts:
                  providerId === 'openai-codex'
                    ? [LOGGED_IN_ACCOUNT]
                    : [
                        {
                          ...LOGGED_IN_ACCOUNT,
                          subscriptionProviderId: 'xai' as const,
                          displayName: 'xAI primary',
                        },
                      ],
              })
          ),
        'provider-subscription.account-quota': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve(
                providerId === 'xai'
                  ? {
                      subscriptionProviderId: 'xai' as const,
                      accountSlotId: 'primary',
                      availability: 'available' as const,
                      observedAt: TIMESTAMP,
                      windows: [{ id: 'included', periodType: 'weekly', resetsAt: TIMESTAMP }],
                    }
                  : CODEX_QUOTA
              )
          ),
      },
    });
    renderScreen(client);

    const xai = await screen.findByRole('region', { name: 'xAI' });
    expect(within(xai).getByText('Provider did not report usage')).toBeInTheDocument();
    expect(within(xai).getByText('Included')).toBeInTheDocument();
    expect(within(xai).getByText('Weekly')).toBeInTheDocument();
    expect(within(xai).queryByRole('meter')).not.toBeInTheDocument();
    expect(within(xai).queryByText(/0%/)).not.toBeInTheDocument();
    expect(within(xai).queryByText(/remaining/)).not.toBeInTheDocument();
    expect(within(xai).queryByText(/used/)).not.toBeInTheDocument();
    expect(
      within(xai)
        .getAllByRole('time')
        .filter((node) => node.getAttribute('datetime') === TIMESTAMP)
    ).toHaveLength(2);
    expect(within(xai).getByText('Resets', { exact: false })).toBeInTheDocument();
    expect(within(xai).getByText('Last checked', { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('meter', { name: 'Primary remaining 59.6%' })).toBeInTheDocument();
  });

  it('renders effective Codex toggle defaults and sends exact settings bodies', async () => {
    const user = userEvent.setup();
    const updateCodexSettings = vi
      .fn()
      .mockImplementation(
        ({
          settings,
          subscriptionProviderId,
          accountSlotId,
        }: {
          settings: Record<string, boolean>;
          subscriptionProviderId: string;
          accountSlotId: string;
        }) =>
          Promise.resolve({
            ...LOGGED_IN_ACCOUNT,
            subscriptionProviderId,
            accountSlotId,
            ...settings,
          })
      );
    const client = makeConnectedClient({
      operations: { 'provider-subscription.codex-settings': updateCodexSettings },
    });
    renderScreen(client);
    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    expect(within(codex).getByRole('switch', { name: 'Auto-use weekly reset' })).toBeChecked();
    expect(within(codex).getByRole('switch', { name: 'Auto-use expiring reset' })).toBeChecked();
    expect(within(codex).getByRole('switch', { name: 'Use credits' })).not.toBeChecked();
    await user.click(within(codex).getByRole('switch', { name: 'Use credits' }));
    await waitFor(() =>
      expect(updateCodexSettings).toHaveBeenCalledExactlyOnceWith(
        {
          expectedReadSet: baseSet(REV_1),
          subscriptionProviderId: 'openai-codex',
          accountSlotId: 'primary',
          settings: { codexUseCredits: true },
        },
        { requestId: expect.any(String) }
      )
    );
    await waitFor(() =>
      expect(within(codex).getByRole('switch', { name: 'Use credits' })).toBeChecked()
    );
  });

  it('reuses one redeemRequestId for reset retry after an unknown outcome', async () => {
    const user = userEvent.setup();
    const useReset = vi
      .fn()
      .mockImplementationOnce(async (input) => ({ ...input, outcome: 'unknown' }))
      .mockImplementationOnce(async (input) => ({ ...input, outcome: 'reset' }));
    const client = makeConnectedClient({
      operations: { 'provider-subscription.account-use-reset': useReset },
    });
    renderScreen(client);
    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    await user.click(within(codex).getByRole('button', { name: 'Use reset' }));
    await within(codex).findByText(unknownOutcome.bankedReset);
    expect(useReset).toHaveBeenCalledOnce();
    const first = structuredClone(useReset.mock.calls[0]);
    expect(first[0]).toEqual({
      subscriptionProviderId: 'openai-codex',
      accountSlotId: 'primary',
      redeemRequestId: expect.any(String),
    });
    expect(within(codex).getByRole('button', { name: 'Use reset' })).toBeDisabled();
    await repeatChange(user, within(codex));
    await waitFor(() => expect(useReset).toHaveBeenCalledTimes(2));
    expect(useReset.mock.calls[1]).toEqual(first);
    expect(await within(codex).findByText('Reset applied.')).toBeInTheDocument();
  });

  it('omits Codex reset controls on xAI accounts', async () => {
    const client = makeConnectedClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts: [
                  {
                    ...LOGGED_IN_ACCOUNT,
                    subscriptionProviderId: providerId,
                    displayName: providerId === 'xai' ? 'xAI primary' : 'Codex primary',
                  },
                ],
              })
          ),
      },
    });
    renderScreen(client);
    const xai = await screen.findByRole('region', { name: 'xAI' });
    expect(within(xai).queryByRole('button', { name: 'Use reset' })).not.toBeInTheDocument();
    expect(
      within(xai).queryByRole('switch', { name: 'Auto-use weekly reset' })
    ).not.toBeInTheDocument();
    expect(within(xai).queryByText('Codex credits and resets')).not.toBeInTheDocument();
  });

  it('shows unknown Codex quota fields instead of zero', async () => {
    const client = makeConnectedClient({
      operations: {
        'provider-subscription.account-quota': vi.fn().mockResolvedValue({
          ...CODEX_QUOTA,
          windows: [{ id: 'primary', periodType: 'weekly' }],
        }),
      },
    });
    renderScreen(client);
    const codex = await screen.findByRole('region', { name: 'OpenAI Codex' });
    expect(within(codex).getByText('Banked resets unknown')).toBeInTheDocument();
    expect(within(codex).getByText(/Credits unknown/)).toBeInTheDocument();
    expect(within(codex).getByText(/Held unknown/)).toBeInTheDocument();
    expect(within(codex).getByText('Active until unknown')).toBeInTheDocument();
    expect(within(codex).queryByText(/Banked resets 0/)).not.toBeInTheDocument();
  });

  it('loads auto-top-up only from costs expand and retains marked quota and auto-top-up observations after failed refreshes', async () => {
    const user = userEvent.setup();
    // The provider-subscription spec requires explicit USD zero; normalize Intl spaces for text queries.
    const prepaidZero = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' })
      .format(0)
      .replace(/\s/g, ' ');
    const autoTopupResponse = {
      subscriptionProviderId: 'xai',
      accountSlotId: 'primary',
      observedAt: TIMESTAMP,
      availability: 'available',
      currency: 'USD',
      enabled: true,
      thresholdCents: 100,
    };
    // Billing is already visible when the separate lazy auto-top-up read is still pending.
    let finishAutoTopup = () => {};
    const getAccountAutoTopup = vi
      .fn()
      .mockResolvedValue(autoTopupResponse)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishAutoTopup = () => resolve(autoTopupResponse);
          })
      );
    const getAccountQuota = vi
      .fn()
      .mockImplementation(
        ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
          providerId === 'xai'
            ? Promise.resolve({
                subscriptionProviderId: 'xai' as const,
                accountSlotId: 'primary',
                availability: 'available' as const,
                observedAt: TIMESTAMP,
                planType: 'SuperGrok',
                subscriptionActive: true,
                accountObservedAt: TIMESTAMP,
                windows: [
                  {
                    id: 'included',
                    usedPercent: 0,
                    remainingPercent: 100,
                    periodType: 'weekly',
                    resetsAt: TIMESTAMP,
                  },
                ],
                billing: {
                  currency: 'USD' as const,
                  prepaidBalanceCents: 0,
                  sharedAllowance: true,
                },
              })
            : Promise.resolve(CODEX_QUOTA)
      );
    const client = makeConnectedClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts:
                  providerId === 'openai-codex'
                    ? [LOGGED_IN_ACCOUNT]
                    : [
                        {
                          ...LOGGED_IN_ACCOUNT,
                          subscriptionProviderId: 'xai' as const,
                          displayName: 'xAI primary',
                        },
                      ],
              })
          ),
        'provider-subscription.account-quota': getAccountQuota,
        'provider-subscription.account-auto-topup': getAccountAutoTopup,
      },
    });
    renderScreen(client);

    const xai = await screen.findByRole('region', { name: 'xAI' });
    expect(within(xai).getByText('Build subscription eligibility: eligible')).toBeInTheDocument();
    expect(within(xai).getByText(/Shared allowance/)).toBeInTheDocument();
    expect(within(xai).getByText('Included 100% remaining')).toBeInTheDocument();
    expect(await within(xai).findByText('Fresh')).toBeInTheDocument();
    expect(observationState(xai, 'Last checked')).toHaveAttribute('data-observed-state', 'stale');
    expect(within(xai).queryByText('0% used')).not.toBeInTheDocument();
    expect(getAccountAutoTopup).not.toHaveBeenCalled();
    expect(getAccountQuota).toHaveBeenCalledTimes(2);

    await user.click(within(xai).getByText('Balance and costs'));
    expect(await within(xai).findByText(`Prepaid ${prepaidZero}`)).toBeInTheDocument();
    expect(within(xai).getByText('Extra spend not reported')).toBeInTheDocument();
    expect(within(xai).getByText('Spend cap not reported')).toBeInTheDocument();
    expect(await within(xai).findByText('Checking auto top-up…')).toBeInTheDocument();
    expect(within(xai).queryByText('Auto top-up not reported')).not.toBeInTheDocument();
    expect(within(xai).queryByText(/exhaust/i)).not.toBeInTheDocument();
    await waitFor(() => expect(getAccountAutoTopup).toHaveBeenCalledTimes(1));
    expect(getAccountAutoTopup).toHaveBeenCalledWith({
      subscriptionProviderId: 'xai',
      accountSlotId: 'primary',
    });
    finishAutoTopup();
    expect(await within(xai).findByText('Auto top-up enabled')).toBeInTheDocument();
    expect(within(xai).getByText(/Top-up threshold/)).toBeInTheDocument();
    expect(within(xai).queryByText('Checking auto top-up…')).not.toBeInTheDocument();

    getAccountQuota.mockImplementation(
      ({ subscriptionProviderId: providerId }: { subscriptionProviderId: string }) =>
        providerId === 'xai'
          ? Promise.reject(new ApiCallError(500, 'private-refresh-canary'))
          : Promise.resolve(CODEX_QUOTA)
    );
    await user.click(within(xai).getByRole('button', { name: 'Refresh quota' }));
    expect(await within(xai).findByText("Couldn't refresh quota.")).toBeInTheDocument();
    expect(within(xai).getByText('Included 100% remaining')).toBeInTheDocument();
    expect(within(xai).getByRole('meter')).toBeInTheDocument();
    expect(observationState(xai, 'Last checked')).toHaveAttribute(
      'data-observed-state',
      'retained'
    );
    expect(within(xai).queryByText(/private-refresh-canary/)).not.toBeInTheDocument();
    await waitFor(() => expect(getAccountAutoTopup).toHaveBeenCalledTimes(2));
    expect(
      getAccountQuota.mock.calls.filter(
        ([{ subscriptionProviderId: provider }]) => provider === 'openai-codex'
      )
    ).toHaveLength(1);
    expect(screen.getByRole('meter', { name: 'Primary remaining 59.6%' })).toBeInTheDocument();

    getAccountAutoTopup.mockResolvedValueOnce({
      subscriptionProviderId: 'xai',
      accountSlotId: 'primary',
      observedAt: TIMESTAMP,
      availability: 'temporarily_unavailable',
    });
    await user.click(within(xai).getByRole('button', { name: 'Refresh quota' }));
    expect(await within(xai).findByText('Auto top-up query failed.')).toBeInTheDocument();
    expect(within(xai).getByText('Auto top-up enabled')).toBeInTheDocument();
    expect(within(xai).getByText(/Top-up threshold/)).toBeInTheDocument();
    expect(observationState(xai, 'Auto top-up checked')).toHaveAttribute(
      'data-observed-state',
      'retained'
    );

    getAccountAutoTopup.mockRejectedValue(new ApiCallError(500, 'private-rule-canary'));
    await user.click(within(xai).getByRole('button', { name: 'Refresh quota' }));
    expect(await within(xai).findByText('Auto top-up query failed.')).toBeInTheDocument();
    expect(within(xai).getByText('Auto top-up enabled')).toBeInTheDocument();
    expect(observationState(xai, 'Auto top-up checked')).toHaveAttribute(
      'data-observed-state',
      'retained'
    );
    expect(within(xai).queryByText(/private-rule-canary/)).not.toBeInTheDocument();
  });
});

const GATEWAY_DIAGNOSTICS = {
  ...DIAGNOSTICS,
  providers: {
    ...DIAGNOSTICS.providers,
    registry: [
      {
        ...DIAGNOSTICS.providers.registry[0],
        metadataKey: 'openai',
        modelDetails: [
          {
            id: 'gpt-demo',
            context: { value: 300000, source: 'deployment-extension' },
            output: { value: null, source: null },
            inputModalities: { value: [], source: 'profile-override' },
            outputModalities: { value: ['text'], source: 'upstream-snapshot' },
            reasoning: { value: false, source: 'profile-override' },
            reasoningEffortLevels: { value: [], source: 'deployment-extension' },
            cost: {
              input: { value: 0, source: 'profile-override' },
              output: { value: null, source: null },
              cache_read: { value: null, source: null },
              cache_write: { value: null, source: null },
            },
          },
        ],
      },
      {
        ...DIAGNOSTICS.providers.registry[0],
        id: 'provider_codex',
        displayName: 'Codex work',
        kind: 'oauth',
        metadataKey: 'openai_codex',
        subscriptionAccount: { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' },
      },
    ],
  },
  gateway: {
    ...DIAGNOSTICS.gateway,
    models: [
      {
        id: 'tier',
        displayName: 'Tier',
        capabilities: ['responses'],
        routing: { strategy: 'manual' },
        contract: { context: 300000, output: null, inputModalities: [], reasoning: false },
        routes: [
          {
            id: 'primary',
            providerProfileId: 'provider_codex',
            providerModel: 'gpt-demo',
            available: false,
            unavailableReason: 'subscription_account_logged_out',
          },
          {
            id: 'backup',
            providerProfileId: 'provider_demo',
            providerModel: 'gpt-demo',
            available: true,
            unavailableReason: null,
          },
        ],
      },
    ],
  },
};

describe('Activation notices and extension warnings for Models and providers (DESIGN §9.12)', () => {
  const warningA = {
    path: 'logicalModels[0]',
    key: 'modalities',
    message: 'The image model does not accept text. A Worker cannot start with it.',
  };
  const warningB = {
    path: 'extensions.note',
    key: 'note',
    message: 'Unknown extension note is ignored.',
  };
  const duplicateWarnings = [warningA, warningB, { ...warningA }];

  function expectNotices(horizonText: string, hasWarnings: boolean) {
    expect(screen.getByText(horizonText)).toBeVisible();
    if (hasWarnings) {
      for (const item of [warningA, warningB]) {
        const text = `${item.path}: ${item.message}`;
        const matches = screen.queryAllByText(text);
        expect.soft(matches, text).toHaveLength(1);
        if (!matches.length) continue;
        expect(matches[0]).toBeVisible();
        expect(matches[0]!.closest('[data-variant="notice"]')).toHaveAttribute('role', 'status');
      }
    } else {
      expect(screen.queryByText(`${warningA.path}: ${warningA.message}`)).not.toBeInTheDocument();
    }
  }

  it.each([
    {
      flow: 'guided setup',
      label: 'horizon only',
      horizons: [{ fieldPath: 'credentialSource', horizon: 'immediate' as const }],
      horizonText: 'Applies right away',
      warnings: [],
      hasWarnings: false,
    },
    {
      flow: 'guided setup',
      label: 'horizon and warnings',
      horizons: [{ fieldPath: 'models', horizon: 'turn-admission' as const }],
      horizonText: 'Applies to new turns',
      warnings: duplicateWarnings,
      hasWarnings: true,
    },
    {
      flow: 'provider creation',
      label: 'horizon only',
      horizons: [{ fieldPath: 'credentialSource', horizon: 'immediate' as const }],
      horizonText: 'Applies right away',
      warnings: [],
      hasWarnings: false,
    },
    {
      flow: 'provider creation',
      label: 'horizon and warnings',
      horizons: [{ fieldPath: 'server', horizon: 'process-restart' as const }],
      horizonText: 'Restart required to take effect',
      warnings: duplicateWarnings,
      hasWarnings: true,
    },
  ])(
    'shows activation horizon and deduplicated warnings after $flow with $label',
    async ({ flow, horizons, horizonText, warnings, hasWarnings }) => {
      const user = userEvent.setup();
      const apply = vi
        .fn()
        .mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
          configApplyResult(key, REV_2, { horizons, warnings })
        );
      const client = makeClient({ operations: { 'config.apply': apply } });
      renderScreen(client);
      if (flow === 'guided setup') {
        await user.type(await screen.findByLabelText('Setup Provider id'), 'sample');
        await user.type(screen.getByLabelText('Setup account slot'), 'secondary');
        await user.type(screen.getByLabelText('Setup models'), 'gpt-5');
        await user.click(screen.getByRole('button', { name: 'Add subscription Provider' }));
        expect(await screen.findByText(`Profile saved revision: ${REV_2}`)).toBeVisible();
        expect(client.operations['provider-subscription.login-start']).toHaveBeenCalledTimes(1);
      } else {
        await user.click(await screen.findByText('Add a Provider profile manually'));
        await user.type(screen.getByLabelText('Provider id'), 'sample');
        await user.type(screen.getByLabelText('Provider display name'), 'Sample');
        await user.type(screen.getByLabelText('Vendor'), 'sample');
        await user.type(screen.getByLabelText('Base URL'), 'https://example.org');
        await user.type(screen.getByLabelText('Provider models'), 'example');
        await user.type(screen.getByLabelText('Default model'), 'example');
        await user.type(screen.getByLabelText('Initial API key'), API_KEY);
        await user.click(screen.getByRole('button', { name: 'Create provider profile' }));
        expect(await screen.findByText(new RegExp(`Provider saved.*${REV_2}`))).toBeVisible();
      }
      expect(apply).toHaveBeenCalledTimes(1);
      expectNotices(horizonText, hasWarnings);
    }
  );

  it.each([
    { source: 'apply warnings', warnings: duplicateWarnings, hasWarnings: true },
    { source: 'validation fallback', warnings: [], hasWarnings: true },
  ])(
    'shows deduplicated warnings after an editor save from $source',
    async ({ warnings, hasWarnings }) => {
      const earlier = 'The validation preview used a different limit.';
      const user = userEvent.setup();
      const gatewayKey: ConfigEntityKey = {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'gateway',
        instanceId: 'default',
      };
      const gatewayDoc = {
        schemaVersion: 1,
        requiredFeatures: ['openkit.gateway-routing.v1'],
        logicalModels: [
          {
            id: 'tier',
            displayName: 'Tier',
            contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
            routes: [
              { id: 'primary', providerProfileId: 'provider_demo', providerModel: 'gpt-demo' },
            ],
          },
        ],
      };
      const apply = vi.fn().mockResolvedValue(
        configApplyResult(gatewayKey, REV_2, {
          horizons: [{ fieldPath: 'logicalModels', horizon: 'turn-admission' }],
          warnings,
        })
      );
      const client = makeClient({
        operations: {
          'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
          'config.read': vi
            .fn()
            .mockResolvedValueOnce(configRead(gatewayKey, REV_1, gatewayDoc))
            .mockResolvedValue(configRead(gatewayKey, REV_2, gatewayDoc)),
          'config.validate': vi.fn().mockResolvedValue({
            valid: true,
            key: gatewayKey,
            targetGeneration: TARGET_GEN,
            documentDigest: REV_2,
            warnings: warnings.length
              ? [{ path: 'logicalModels[0]', key: 'preview', message: earlier }]
              : duplicateWarnings,
            horizons: [{ fieldPath: 'logicalModels', horizon: 'turn-admission' }],
            unavailableDependents: [],
            widening: false,
            nonLockoutOk: true,
            errors: [],
          }),
          'config.apply': apply,
        },
      });
      renderScreen(client);
      await user.click(await screen.findByRole('button', { name: 'Edit route' }));
      await user.click(await screen.findByRole('button', { name: 'Save routes' }));
      expect(await screen.findByText(`Saved revision: ${REV_2}`)).toBeVisible();
      expect(apply).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(earlier)).not.toBeInTheDocument();
      expectNotices('Applies to new turns', hasWarnings);
    }
  );
});

describe('Unified Gateway acceptance', () => {
  it('composes cards and displays active model sources and ordered unavailable routes without promotion', async () => {
    const client = makeClient({
      operations: { 'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS) },
    });
    renderScreen(client);
    expect(
      await screen.findByRole('heading', { name: 'Models and providers', level: 1 })
    ).toBeInTheDocument();
    for (const name of ['In use', 'Providers', 'Not set up'])
      expect(await screen.findByRole('heading', { name, level: 2 })).toBeInTheDocument();
    const card = screen.getByRole('region', { name: 'Codex work' });
    expect(within(card).getByText('Codex primary')).toBeInTheDocument();
    expect(within(card).getByText(/Used by: Tier \(primary\)/)).toBeInTheDocument();
    expect(screen.getByText('Context: 300000 · deployment extension')).toBeInTheDocument();
    expect(screen.getByText('Output: Unknown · not reported')).toBeInTheDocument();
    expect(screen.getByText('Input price: 0 · profile override')).toBeInTheDocument();
    const logical = screen.getByRole('region', { name: 'Tier' });
    const members = within(logical).getAllByRole('listitem');
    expect(members[0]).toHaveTextContent('Primary');
    expect(members[0]).toHaveTextContent('Codex work');
    expect(members[0]).toHaveTextContent('unavailable: slot not signed in');
    expect(members[1]).toHaveTextContent('Backup 1');
    expect(members[1]).toHaveTextContent('Demo provider');
    expect(members[1]).toHaveTextContent('available');
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
    expect(client.operations['config.bundle-apply']).not.toHaveBeenCalled();
  });

  it('discovers pending status on mount and leaves Log out and Remove enabled with references', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
        'provider-subscription.account-status': vi.fn().mockResolvedValue(PENDING_ACCOUNT),
      },
    });
    renderScreen(client);
    const card = await screen.findByRole('region', { name: 'Codex work' });
    expect(await within(card).findByText('Connecting')).toBeInTheDocument();
    await user.click(within(card).getByText('Account settings'));
    expect(within(card).getByRole('button', { name: 'Log out' })).toBeEnabled();
    expect(within(card).getByRole('button', { name: 'Remove account' })).toBeEnabled();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await user.click(within(card).getByRole('button', { name: 'Remove account' }));
    expect(client.operations['provider-subscription.account-delete']).toHaveBeenCalledWith(
      {
        expectedReadSet: baseSet(REV_1),
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
      },
      { requestId: expect.any(String) }
    );
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
  });

  async function setupSubscription(outcome: 'refusal' | 'lost' | 'direct') {
    const user = userEvent.setup();
    const providerKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'codex-new',
    };
    const pendingProviderKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'provider',
      instanceId: 'codex-pending',
    };
    const removedRev = `sha256:${'9'.repeat(64)}`;
    let providerHeadMode: 'absent' | 'removed' | 'active' = 'absent';
    let pendingHeadMode: 'absent' | 'active' = 'absent';
    let directHeadMode: 'absent' | 'active' = 'absent';

    const apply = vi.fn();
    if (outcome === 'refusal')
      apply
        .mockRejectedValueOnce(await coreFailure(409, 'config_revision_conflict', 'private-canary'))
        .mockImplementationOnce(async () => {
          providerHeadMode = 'active';
          return configApplyResult(providerKey, REV_2);
        });
    else if (outcome === 'lost')
      apply
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockImplementationOnce(async () => {
          pendingHeadMode = 'active';
          return configApplyResult(pendingProviderKey, REV_2, { replayed: true });
        });
    else
      apply.mockImplementationOnce(async () => {
        directHeadMode = 'active';
        return configApplyResult(
          { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'codex-direct' },
          REV_2
        );
      });
    const client = makeClient({
      operations: {
        'config.apply': apply,
        'config.read': withGateway(async (key) => {
          if (key.kind === 'provider' && key.instanceId === 'codex-new') {
            if (providerHeadMode === 'absent') return configRead(key, null, null);
            if (providerHeadMode === 'active') {
              return configRead(key, REV_2, {
                schemaVersion: 2,
                id: 'codex-new',
                displayName: 'codex-new',
                kind: 'oauth',
                vendor: 'openai_codex',
                models: ['gpt-5'],
                defaultModel: 'gpt-5',
                credentialSource: {
                  kind: 'subscription',
                  subscriptionProviderId: 'openai-codex',
                  accountSlotId: 'secondary',
                },
              });
            }
            return {
              ...configRead(key, removedRev, null),
              selectedRevision: {
                key,
                revisionId: removedRev,
                predecessorId: null,
                documentDigest: removedRev,
                documentVersion: 2,
                schemaVersion: 2,
                origin: 'publication' as const,
                removed: true,
                publishedAt: TIMESTAMP,
                decisionId: 'dec_rm',
                auditEventId: 'aud_rm',
                reason: 'removed',
              },
              document: null,
            };
          }
          if (key.kind === 'provider' && key.instanceId === 'codex-pending') {
            return pendingHeadMode === 'active'
              ? configRead(key, REV_2, {
                  schemaVersion: 2,
                  id: 'codex-pending',
                  displayName: 'codex-pending',
                  kind: 'oauth',
                  vendor: 'openai_codex',
                  models: ['gpt-5'],
                  defaultModel: 'gpt-5',
                  credentialSource: {
                    kind: 'subscription',
                    subscriptionProviderId: 'openai-codex',
                    accountSlotId: 'tertiary',
                  },
                })
              : configRead(key, null, null);
          }
          if (key.kind === 'provider' && key.instanceId === 'codex-direct') {
            return directHeadMode === 'active'
              ? configRead(key, REV_2, {
                  schemaVersion: 2,
                  id: 'codex-direct',
                  displayName: 'codex-direct',
                  kind: 'oauth',
                  vendor: 'openai_codex',
                  models: ['gpt-5'],
                  defaultModel: 'gpt-5',
                  credentialSource: {
                    kind: 'subscription',
                    subscriptionProviderId: 'openai-codex',
                    accountSlotId: 'slot-a',
                  },
                })
              : configRead(key, null, null);
          }
          return defaultProviderRead(key);
        }),
      },
    });
    const { queryClient, remountInSameSession } = renderScreen(client);

    return {
      user,
      client,
      apply,
      queryClient,
      remountInSameSession,
      removedRev,
      removeProvider: () => {
        providerHeadMode = 'removed';
      },
    };
  }
  it.each(['immediately', 'after fresh diagnostics'])(
    'retries only the refused profile on the reviewed revision without starting login (%s)',
    async (when) => {
      const { user, client, apply, removedRev, removeProvider, queryClient } =
        await setupSubscription('refusal');
      const idField = await screen.findByLabelText('Setup Provider id');
      const slotField = screen.getByLabelText('Setup account slot');
      const modelsField = screen.getByLabelText('Setup models');
      await user.type(idField, 'codex-new');
      await user.type(slotField, 'secondary');
      await user.type(modelsField, 'gpt-5');
      await user.click(screen.getByRole('button', { name: 'Add subscription Provider' }));
      expect(await screen.findByText(/Slot creation: completed/)).toBeInTheDocument();
      await screen.findByText(/Profile creation: The configuration changed. Load it again./);
      expect(client.operations['provider-subscription.login-start']).not.toHaveBeenCalled();
      expect(
        screen.queryByRole('button', { name: 'Retry profile creation' })
      ).not.toBeInTheDocument();
      removeProvider();
      await user.click(screen.getByRole('button', { name: 'Review current state' }));
      expect(
        await screen.findByText(
          new RegExp(`Provider "codex-new" was previously removed at revision ${removedRev}`)
        )
      ).toBeVisible();
      if (when === 'after fresh diagnostics') {
        const reads = vi.mocked(client.operations['diagnostics.app']);
        const count = reads.mock.calls.length;
        await act(async () =>
          queryClient.refetchQueries(
            { queryKey: [...settingsKeys.aiInterface, 'diagnostics'], exact: true },
            { throwOnError: true }
          )
        );
        expect(reads.mock.calls.length).toBeGreaterThan(count);
      }
      await user.click(
        screen.getByRole('button', { name: 'Retry profile creation on reviewed revision' })
      );
      expect(await screen.findByText('Profile creation: completed')).toBeInTheDocument();
      expect(screen.getByText(`Profile saved revision: ${REV_2}`)).toBeInTheDocument();
      expect(screen.getByText('Device login: not started')).toBeInTheDocument();
      expect(screen.getByText(/account card.*sign in if needed/i)).toBeVisible();
      expect(apply.mock.calls[1]?.[0]?.expectedReadSet).toEqual(baseSet(removedRev));
      expect(client.operations['provider-subscription.login-start']).not.toHaveBeenCalled();
      expect(client.operations['provider-subscription.account-status']).not.toHaveBeenCalledWith(
        expect.objectContaining({ accountSlotId: 'secondary' })
      );
      expect(idField).toHaveValue('codex-new');
      expect(slotField).toHaveValue('secondary');
      expect(modelsField).toHaveValue('gpt-5');

      expect(client.operations['provider-subscription.account-create']).toHaveBeenCalledOnce();
      expect(apply).toHaveBeenCalledTimes(2);
      expect(document.body).not.toHaveTextContent('private-canary');
    }
  );
  async function unansweredProfile() {
    const page = await setupSubscription('lost');
    const { user, client, apply } = page;
    await user.clear(await screen.findByLabelText('Setup Provider id'));
    await user.type(screen.getByLabelText('Setup Provider id'), 'codex-pending');
    await user.clear(screen.getByLabelText('Setup account slot'));
    await user.type(screen.getByLabelText('Setup account slot'), 'tertiary');
    await user.clear(screen.getByLabelText('Setup models'));
    await user.type(screen.getByLabelText('Setup models'), 'gpt-5');
    await user.click(screen.getByRole('button', { name: 'Add subscription Provider' }));
    expect(
      await screen.findByText(/pending change notice.*account card.*sign in if needed/i)
    ).toBeVisible();

    await screen.findByText(unknownOutcome.pendingProvider);
    expect(apply).toHaveBeenCalledOnce();
    expect(client.operations['provider-subscription.login-start']).not.toHaveBeenCalled();
    return page;
  }
  it('ends setup when the profile answer is lost and repeats only the profile', async () => {
    const { user, client, apply } = await unansweredProfile();
    const first = structuredClone(apply.mock.calls[0]);
    await repeatChange(user);
    await waitFor(() => expect(apply.mock.calls).toEqual([first, first]));
    await waitFor(() => expect(screen.queryByText(unknownOutcome.pendingProvider)).toBeNull());
    expect(client.operations['provider-subscription.account-create']).toHaveBeenCalledOnce();
    expect(client.operations['provider-subscription.login-start']).not.toHaveBeenCalled();
  });
  it('blocks another setup for the same unanswered profile before slot creation and on return', async () => {
    const { user, client, apply, remountInSameSession } = await unansweredProfile();
    await user.click(screen.getByRole('button', { name: 'Start another setup' }));
    for (const visit of ['same', 'return']) {
      if (visit === 'return') remountInSameSession();
      const id = await screen.findByLabelText('Setup Provider id');
      await user.clear(id);
      await user.type(id, 'codex-pending');
      const slot = screen.getByLabelText('Setup account slot');
      await user.clear(slot);
      await user.type(slot, 'another-slot');
      const models = screen.getByLabelText('Setup models');
      await user.clear(models);
      await user.type(models, 'gpt-5');
      const add = screen.getByRole('button', { name: 'Add subscription Provider' });
      expect(add).toBeDisabled();
      expect(screen.getByText(unknownOutcome.pendingProvider)).toBeVisible();
      expect(client.operations['provider-subscription.account-create']).toHaveBeenCalledOnce();
      expect(apply).toHaveBeenCalledOnce();
    }
    await user.click(screen.getByRole('switch', { name: 'Use a retained account slot' }));
    await user.click(screen.getByRole('button', { name: /Setup retained slot/ }));
    await user.click(
      within(await screen.findByRole('listbox')).getByRole('option', { name: 'Codex primary' })
    );

    expect(screen.getByRole('button', { name: 'Add subscription Provider' })).toBeDisabled();
    expect(client.operations['provider-subscription.login-start']).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledOnce();
  });
  it('starts login once when another slot is selected for a profile already created', async () => {
    const { user, client, apply, remountInSameSession } = await setupSubscription('direct');
    await user.clear(await screen.findByLabelText('Setup Provider id'));
    await user.type(screen.getByLabelText('Setup Provider id'), 'codex-direct');
    await user.clear(await screen.findByLabelText('Setup account slot'));
    await user.type(screen.getByLabelText('Setup account slot'), 'slot-a');
    await user.clear(screen.getByLabelText('Setup models'));
    await user.type(screen.getByLabelText('Setup models'), 'gpt-5');
    await user.click(screen.getByRole('button', { name: 'Add subscription Provider' }));
    await waitFor(() =>
      expect(client.operations['provider-subscription.login-start']).toHaveBeenCalledTimes(1)
    );
    expect(client.operations['provider-subscription.login-start']).toHaveBeenLastCalledWith(
      {
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'slot-a',
        mode: 'device_code',
      },
      { requestId: expect.any(String) }
    );
    remountInSameSession();
    await user.type(await screen.findByLabelText('Setup Provider id'), 'codex-direct');
    await user.click(screen.getByRole('switch', { name: 'Use a retained account slot' }));
    await user.click(screen.getByRole('button', { name: /Setup retained slot/ }));
    await user.click(
      within(await screen.findByRole('listbox')).getByRole('option', { name: 'Codex primary' })
    );
    await user.type(screen.getByLabelText('Setup models'), 'gpt-5');
    await user.click(screen.getByRole('button', { name: 'Add subscription Provider' }));
    expect(await screen.findByText(/Profile creation: source revision changed/i)).toBeVisible();
    expect(client.operations['provider-subscription.login-start']).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledOnce();
  });
  it.each([
    [
      'config_revision_conflict',
      'The provider settings changed or its key is being updated. Reload the provider before removing it.',
    ],
    [
      'conflict',
      'The provider settings changed or its key is being updated. Reload the provider before removing it.',
    ],
  ] as const)(
    'explains a refused provider removal for %s without claiming success',
    async (code, message) => {
      const user = userEvent.setup();
      const apply = vi.fn().mockRejectedValue(await coreFailure(409, code, 'private diagnostic'));
      const client = makeClient({ operations: { 'config.apply': apply } });
      const { unmount } = renderScreen(client);
      const card = await screen.findByRole('region', { name: 'Demo provider' });
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      await user.click(within(card).getByRole('button', { name: 'Remove Provider' }));
      await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
      expect(await within(card).findByRole('alert')).toHaveTextContent(message);
      expect(screen.queryByText(/private diagnostic|Provider removed/)).not.toBeInTheDocument();
      if (code === 'conflict') {
        unmount();
        renderScreen(client);
        await screen.findByRole('region', { name: 'Demo provider' });
        expect(
          screen.queryByText(/could not confirm provider removal|don't know if the provider/i)
        ).toBeNull();
        expect(apply).toHaveBeenCalledOnce();
      }
    }
  );

  it('holds a provider removal that needs recovery', async () => {
    const user = userEvent.setup();
    const apply = vi
      .fn()
      .mockRejectedValue(await coreFailure(409, 'recovery_required', 'Recovery required'));
    const client = makeClient({ operations: { 'config.apply': apply } });
    renderScreen(client);
    const card = await screen.findByRole('region', { name: 'Demo provider' });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await user.click(within(card).getByRole('button', { name: 'Remove Provider' }));
    await screen.findByText(unknownOutcome.removeProvider);
    expect(screen.getByText(/Recovery required/)).toBeVisible();
    expect(within(card).getByRole('button', { name: 'Remove Provider' })).toBeDisabled();
    expect(screen.queryByText(/^Demo provider was removed/)).toBeNull();
    expect(apply).toHaveBeenCalledOnce();
  });
  it.each([
    [
      409,
      'provider_api_key_update_active',
      'The provider key is being updated or removed. Reload the provider before saving the key.',
    ],
    [404, 'provider_not_found', 'The provider no longer exists. Reload Models and providers.'],
  ] as const)(
    'explains a refused key save for HTTP %i %s and clears the field',
    async (status, code, message) => {
      const user = userEvent.setup();
      const save = vi
        .fn()
        .mockRejectedValue(
          await coreFailure(status, code, status === 404 ? 'Provider profile not found.' : message)
        );
      renderScreen(makeClient({ operations: { 'vault.provider-api-key-set': save } }));
      const card = await screen.findByRole('region', { name: 'Demo provider' });
      const key = await within(card).findByLabelText('Provider API key');
      await user.type(key, API_KEY);
      await user.click(within(card).getByRole('button', { name: 'Save or Replace API key' }));
      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      expect(await within(card).findByRole('alert')).toHaveTextContent(message);
      expect(key).toHaveValue('');
      expect(document.body.textContent).not.toContain(API_KEY);
      expect(screen.queryByText(/API key saved/)).not.toBeInTheDocument();
    }
  );

  // A-POL-102 and Decision 9022. Confirmation must read the exact target and name revision, binding version, and irreversible key withdrawal.
  it('reads exact target before confirmation, explains key withdrawal with revision and binding version, and honors Cancel', async () => {
    const user = userEvent.setup();
    const apply = vi.fn();
    const client = makeClient({ operations: { 'config.apply': apply } });
    renderScreen(client);
    const card = await screen.findByRole('region', { name: 'Demo provider' });
    const confirm = vi.spyOn(window, 'confirm').mockClear().mockReturnValueOnce(false);
    await user.click(within(card).getByRole('button', { name: 'Remove Provider' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(apply).not.toHaveBeenCalled();
    expect(screen.queryByText(/Provider removed/)).not.toBeInTheDocument();
    expect(confirm).toHaveBeenCalledWith(
      `Remove Provider Demo provider? Provider id: provider_demo. Revision: ${REV_PROVIDER}. ` +
        'Saved API key binding: version 1 (vault://vault_019f0000-0000-7000-8000-000000000001). ' +
        'Its model routes will stay authored. Subscription slots are retained. ' +
        'Any API key saved for this provider in OpenKit will be withdrawn. Restoring the provider later cannot bring that key back.'
    );
  });

  it.each([
    ['confirmed', /Saved API key withdrawn and erased from Vault storage\./],
    ['failed', /Vault backend erasure failed\. Check the Vault\./],
    ['unknown', /Vault backend erasure outcome is unknown\. Check the Vault\./],
    [
      'replayed-after-lost-reply',
      "Demo provider was removed. We don't know if its saved API key was erased. Check the Vault.",
    ],
  ] as const)(
    'removes a key profile with expectedProviderKey and keeps externalErasure=%s visible above the list after post-removal refresh until dismissed',
    async (status, expectedErasureText) => {
      const user = userEvent.setup();
      const providerKey: ConfigEntityKey = {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'provider',
        instanceId: 'provider_demo',
      };
      let removed = false;
      const apply = vi.fn().mockImplementation(async () => {
        if (status === 'replayed-after-lost-reply' && !removed) {
          removed = true;
          throw new TypeError('Failed to fetch');
        }
        removed = true;
        return status === 'replayed-after-lost-reply'
          ? configApplyResult(providerKey, REV_2, { removed: true, replayed: true })
          : configApplyResult(providerKey, REV_2, {
              removed: true,
              horizons: [{ fieldPath: 'removed', horizon: 'immediate' }],
              externalErasure: {
                status,
                referenceId: 'vault_019f0000-0000-7000-8000-000000000001',
              },
            });
      });
      const diagnostics = vi.fn().mockImplementation(async () =>
        removed
          ? {
              ...GATEWAY_DIAGNOSTICS,
              providers: {
                ...GATEWAY_DIAGNOSTICS.providers,
                registry: GATEWAY_DIAGNOSTICS.providers.registry.filter(
                  (entry) => entry.id !== 'provider_demo'
                ),
              },
            }
          : GATEWAY_DIAGNOSTICS
      );
      const client = makeClient({
        operations: {
          'diagnostics.app': diagnostics,
          'config.apply': apply,
          'config.read': withGateway(async (key) => {
            if (removed && key.kind === 'provider' && key.instanceId === 'provider_demo') {
              return {
                ...configRead(key, REV_2, null),
                selectedRevision: {
                  key,
                  revisionId: REV_2,
                  predecessorId: REV_PROVIDER,
                  documentDigest: REV_2,
                  documentVersion: 2,
                  schemaVersion: 2,
                  origin: 'publication' as const,
                  removed: true,
                  publishedAt: TIMESTAMP,
                  decisionId: 'dec_rm',
                  auditEventId: 'aud_rm',
                  reason: 'removed',
                },
                document: null,
              };
            }
            return defaultProviderRead(key);
          }),
        },
      });
      renderScreen(client);
      const card = await screen.findByRole('region', { name: 'Demo provider' });
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      await user.click(within(card).getByRole('button', { name: 'Remove Provider' }));
      await waitFor(() =>
        expect(apply).toHaveBeenCalledWith(
          expect.objectContaining({
            key: providerKey,
            expectedReadSet: baseSet(REV_PROVIDER),
            text: null,
            remove: true,
            expectedProviderKey: {
              secretRef: 'vault://vault_019f0000-0000-7000-8000-000000000001',
              state: 'active',
              materialVersion: 1,
            },
          })
        )
      );
      if (status === 'replayed-after-lost-reply') {
        const first = structuredClone(apply.mock.calls[0]);
        await screen.findByText(unknownOutcome.removeProvider);
        await lookAgain(user);
        await screen.findByText('Demo provider is no longer in the list.');
        expect(screen.getByText(unknownOutcome.removeProvider)).toBeVisible();
        expect(apply).toHaveBeenCalledOnce();
        await repeatChange(user);
        await waitFor(() => expect(apply.mock.calls).toEqual([first, first]));
      }
      // Post-removal refresh unmounts the Demo provider card, while the notice stays visible until acknowledged.
      await waitFor(() =>
        expect(screen.queryByRole('region', { name: 'Demo provider' })).not.toBeInTheDocument()
      );
      if (status !== 'replayed-after-lost-reply') {
        expect(screen.getByText(/^Demo provider was removed\./)).toBeVisible();
        expect(apply).toHaveBeenCalledOnce();
      }
      const notice = screen.getByText(expectedErasureText);
      expect(notice).toBeVisible();
      await user.click(
        within(notice.closest<HTMLElement>('[role="status"]')!).getByRole('button', {
          name: 'Dismiss',
        })
      );
      expect(screen.queryByText(expectedErasureText)).not.toBeInTheDocument();
    }
  );

  it('validates an exact extension key, creates absent model-catalog cleanly, and reports activation horizon', async () => {
    const user = userEvent.setup();
    const catalogKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'model-catalog',
      instanceId: 'default',
    };
    const apply = vi.fn().mockResolvedValue(
      configApplyResult(catalogKey, REV_2, {
        horizons: [{ fieldPath: 'providers', horizon: 'turn-admission' }],
      })
    );
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
        'config.read': withGateway(async (key) =>
          key.kind === 'model-catalog' ? configRead(key, null, null) : defaultProviderRead(key)
        ),
        'config.apply': apply,
      },
    });
    renderScreen(client);
    await user.click(
      await screen.findByRole('button', { name: 'Edit metadata openai / gpt-demo' })
    );
    expect(await screen.findByText('Read revision: Not created yet')).toBeInTheDocument();
    const metadata = await screen.findByLabelText('Extension metadata JSON');
    await user.clear(metadata);
    await user.paste('{"cost":{"input":0},"reasoning":false,"modalities":{"input":[]}}');
    await user.click(screen.getByRole('button', { name: 'Save extension' }));
    await waitFor(() => expect(apply).toHaveBeenCalled());
    const request = apply.mock.calls[0]![0];
    expect(request.key).toEqual(catalogKey);
    expect(request.expectedReadSet).toEqual(baseSet(null));
    expect(request.text).toContain('"gpt-demo"');
    expect(request.text).toContain('"input": 0');
    expect(client.operations['config.validate']).toHaveBeenCalledBefore(apply);
    expect(await screen.findByText(`Saved revision: ${REV_2}`)).toBeInTheDocument();
    expect(screen.getByText('Applies to new turns')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reload configuration/i })).toBeNull();
  });
});

describe('Gateway save feedback during verification', () => {
  function setup(operations: Record<string, unknown>) {
    let resume!: () => void;
    const verification = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const listProviders = vi
      .fn()
      .mockResolvedValueOnce(PROVIDERS)
      .mockImplementation(async () => {
        await verification;
        return PROVIDERS;
      });
    const client = makeClient({ listProviders, operations });
    const { queryClient } = renderScreen(client);
    return {
      queryClient,
      user: userEvent.setup(),
      listProviders,
      resume,
      async verify(whileHidden?: () => void) {
        await waitFor(() => expect(listProviders).toHaveBeenCalledTimes(2));
        await waitFor(() =>
          expect(screen.queryByText('Providers', { selector: 'h2' })).not.toBeInTheDocument()
        );
        whileHidden?.();
        await act(async () => resume());
        await screen.findByText('Providers', { selector: 'h2' });
      },
    };
  }

  function setupRefusedApply(operations: Record<string, unknown> = {}) {
    const apply = vi.fn();
    const page = setup({ ...operations, 'config.apply': apply });
    apply.mockImplementation(
      deniedCommands(page.queryClient, coreFailure(403, 'forbidden', 'private diagnostic'))[
        'config.apply'
      ]
    );
    return { ...page, apply };
  }

  it.each([401, 403])(
    'reports a rejected key save after HTTP %s without retaining or resending the value',
    async (status) => {
      const save = vi.fn();
      const { user, verify, queryClient } = setup({ 'vault.provider-api-key-set': save });
      save.mockImplementation(
        deniedCommands(
          queryClient,
          coreFailure(status, status === 401 ? 'unauthorized' : 'forbidden', 'private diagnostic')
        )['vault.provider-api-key-set']
      );
      const input = await screen.findByLabelText('Provider API key');
      await user.type(input, 'synthetic-input');
      await user.click(screen.getByRole('button', { name: 'Save or Replace API key' }));
      await verify(() => {
        expect(screen.queryByLabelText('Provider API key')).not.toBeInTheDocument();
        expect(screen.getByText(/API key was not saved/i)).toBeVisible();
      });
      expect(screen.getByLabelText('Provider API key')).toHaveValue('');
      expect(screen.getByText(/API key was not saved/i)).toBeVisible();
      expect(screen.queryByText(/API key saved|private diagnostic/)).not.toBeInTheDocument();
      expect(save).toHaveBeenCalledTimes(1);
      await user.type(screen.getByLabelText('Provider API key'), 'x');
      expect(screen.queryByText(/API key was not saved/i)).not.toBeInTheDocument();
    }
  );

  it('reserves a key submission before another press can reuse the same input', async () => {
    const { promise, resolve: refuse } = deferred<ApiCallError>();
    const save = vi.fn();
    const { user, verify, queryClient } = setup({ 'vault.provider-api-key-set': save });
    save.mockImplementation(deniedCommands(queryClient, promise)['vault.provider-api-key-set']);
    await user.type(await screen.findByLabelText('Provider API key'), 'synthetic-input');
    const button = screen.getByRole('button', { name: 'Save or Replace API key' });
    await act(async () => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(save).toHaveBeenCalled());
    await act(async () => refuse(await coreFailure(403, 'forbidden', 'private diagnostic')));
    expect(save).toHaveBeenCalledTimes(1);
    await verify();
    expect(screen.getByRole('button', { name: 'Save or Replace API key' })).toBeDisabled();
  });

  it('restores each refused save to its own Provider row after one verification', async () => {
    const { promise, resolve: refuse } = deferred<ApiCallError>();
    const save = vi.fn();
    const { user, listProviders, resume, queryClient } = setup({
      'vault.provider-api-key-set': save,
      'diagnostics.app': vi.fn().mockResolvedValue({
        ...DIAGNOSTICS,
        providers: {
          ...DIAGNOSTICS.providers,
          registry: [
            ...DIAGNOSTICS.providers.registry,
            { ...DIAGNOSTICS.providers.registry[0], id: 'provider_second', displayName: 'Second' },
          ],
        },
      }),
    });
    save.mockImplementation(deniedCommands(queryClient, promise)['vault.provider-api-key-set']);
    const rows = ['Demo provider', 'Second'];
    for (const name of rows) {
      const row = within(await screen.findByRole('region', { name }));
      await user.type(await row.findByLabelText('Provider API key'), 'synthetic-input');
      await user.click(row.getByRole('button', { name: 'Save or Replace API key' }));
    }
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await act(async () => refuse(await coreFailure(403, 'forbidden', 'private diagnostic')));
    await waitFor(() => expect(listProviders).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(screen.queryByLabelText('Provider API key')).not.toBeInTheDocument()
    );
    await act(async () => resume());
    await screen.findByText('Providers', { selector: 'h2' });
    for (const name of rows) {
      const row = within(screen.getByRole('region', { name }));
      expect(row.getByLabelText('Provider API key')).toHaveValue('');
      expect(row.getByText(/API key was not saved/i)).toBeVisible();
    }
    await user.type(
      within(screen.getByRole('region', { name: 'Second' })).getByLabelText('Provider API key'),
      'x'
    );
    expect(
      within(screen.getByRole('region', { name: 'Demo provider' })).getByText(
        /API key was not saved/i
      )
    ).toBeVisible();
    expect(screen.getAllByText(/API key was not saved/i)).toHaveLength(1);
  });

  it('keeps the route draft with its refusal and does not apply it', async () => {
    const gatewayKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const { user, verify, apply } = setupRefusedApply({
      'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
      'config.read': vi.fn().mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
        key.kind === 'gateway'
          ? configRead(gatewayKey, REV_1, {
              schemaVersion: 1,
              requiredFeatures: ['openkit.gateway-routing.v1'],
              logicalModels: [{ id: 'tier', routes: [] }],
            })
          : defaultProviderRead(key)
      ),
    });
    await user.click(await screen.findByRole('button', { name: 'Edit route' }));
    const routes = await screen.findByLabelText('Ordered routes JSON');
    const draft = JSON.stringify([
      { id: 'first', providerProfileId: 'provider_demo', providerModel: 'gpt-demo' },
    ]);
    await user.clear(routes);
    await user.paste(draft);
    await user.click(screen.getByRole('button', { name: 'Save routes' }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    await verify(() => {
      expect(screen.queryByLabelText('Ordered routes JSON')).not.toBeInTheDocument();
      expect(screen.getByText(/Access denied: Configuration save/)).toBeVisible();
    });
    expect(await screen.findByLabelText('Ordered routes JSON')).toHaveValue(draft);
    expect(screen.getByText(/Access denied: Configuration save/)).toBeVisible();
    expect(screen.queryByText(/private diagnostic|Saved revision:/)).not.toBeInTheDocument();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('keeps the selected title model when the save is refused', async () => {
    const gatewayKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    const { user, verify, apply } = setupRefusedApply({
      'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
      'config.read': vi.fn().mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
        key.kind === 'gateway'
          ? configRead(gatewayKey, REV_1, {
              schemaVersion: 1,
              requiredFeatures: ['openkit.gateway-routing.v1'],
              logicalModels: [],
            })
          : defaultProviderRead(key)
      ),
    });
    await user.click(await screen.findByRole('button', { name: /Title model/ }));
    await user.click(await screen.findByRole('option', { name: 'Tier' }));
    await user.click(screen.getByRole('button', { name: 'Save title model' }));
    await verify();
    expect(screen.getByRole('button', { name: /Title model/ })).toHaveTextContent('Tier');
    expect(screen.getByText(/Access denied: Save title model/)).toBeVisible();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('commits a title model change atomically through config.apply and allows a follow-up change on the new revision', async () => {
    const gatewayKey: ConfigEntityKey = {
      scopeKind: 'server',
      ownerId: 'server',
      kind: 'gateway',
      instanceId: 'default',
    };
    let currentDoc: Record<string, unknown> = {
      schemaVersion: 1,
      requiredFeatures: ['openkit.gateway-routing.v1'],
      logicalModels: [],
    };
    let currentRev = REV_1;
    const apply = vi.fn().mockImplementation(async (input: { text: string }) => {
      currentDoc = JSON.parse(input.text);
      currentRev = apply.mock.calls.length === 1 ? REV_2 : REV_GATEWAY;
      return configApplyResult(gatewayKey, currentRev, {
        horizons: [{ fieldPath: 'titleLogicalModelId', horizon: 'turn-admission' }],
      });
    });
    const read = vi
      .fn()
      .mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
        key.kind === 'gateway'
          ? configRead(gatewayKey, currentRev, currentDoc)
          : defaultProviderRead(key)
      );
    const { user } = setup({
      'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
      'config.read': read,
      'config.apply': apply,
    });
    await user.click(await screen.findByRole('button', { name: /Title model/ }));
    await user.click(await screen.findByRole('option', { name: 'Tier' }));
    const save = screen.getByRole('button', { name: 'Save title model' });
    await user.click(save);
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Applies to new turns')).toBeVisible();
    expect(save).toBeDisabled();

    await user.click(screen.getByRole('button', { name: /Title model/ }));
    await user.click(await screen.findByRole('option', { name: 'Off' }));
    expect(save).toBeEnabled();
    await user.click(save);
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
    expect(apply.mock.calls[1]?.[0].expectedReadSet).toEqual(baseSet(REV_2));
    expect(JSON.parse(apply.mock.calls[1]?.[0].text)).not.toHaveProperty('titleLogicalModelId');
  });

  it('shows a refused removal on the original provider after verification', async () => {
    const { user, verify, apply } = setupRefusedApply({
      'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
    });
    const card = await screen.findByRole('region', { name: 'Demo provider' });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await user.click(within(card).getByRole('button', { name: 'Remove Provider' }));
    await verify();
    const current = screen.getByRole('region', { name: 'Demo provider' });
    expect(within(current).getByText(/Provider was not removed/)).toBeVisible();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/private diagnostic|Provider removed/)).not.toBeInTheDocument();
  });

  it('keeps an unsaved provider draft after its creation is refused', async () => {
    const { user, verify, apply } = setupRefusedApply();
    await user.click(await screen.findByText('Add a Provider profile manually'));
    await user.type(screen.getByLabelText('Provider id'), 'sample');
    await user.type(screen.getByLabelText('Provider display name'), 'Sample provider');
    await user.type(screen.getByLabelText('Vendor'), 'sample');
    await user.type(screen.getByLabelText('Base URL'), 'https://example.org');
    await user.type(screen.getByLabelText('Provider models'), 'example');
    await user.type(screen.getByLabelText('Default model'), 'example');
    await user.type(screen.getByLabelText('Initial API key'), API_KEY);
    await user.click(screen.getByRole('button', { name: 'Create provider profile' }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    await verify(() => {
      expect(screen.queryByLabelText('Provider id')).not.toBeInTheDocument();
      expect(screen.getByText(/Provider profile was not created/)).toBeVisible();
    });
    expect(screen.getByLabelText('Provider id')).toHaveValue('sample');
    expect(screen.getByLabelText('Provider display name')).toHaveValue('Sample provider');
    expect(screen.getByText(/Access denied/)).toBeVisible();
    expect(document.body.textContent).not.toContain('private diagnostic');
  });
});

describe('Authored Gateway settings (A-STO-43, DESIGN §9.12)', () => {
  const model = {
    id: 'tier',
    displayName: 'Tier',
    contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
  };
  const gateway = { schemaVersion: 1, requiredFeatures: ['openkit.gateway-routing.v1'] };
  const gatewayKey: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  };
  const maskedModel = 'example/sk-model';

  function openGateway(
    content: Record<string, unknown>,
    diagnostics: object = GATEWAY_DIAGNOSTICS.gateway
  ) {
    const read = vi
      .fn()
      .mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
        key.kind === 'gateway' ? configRead(gatewayKey, REV_1, content) : defaultProviderRead(key)
      );
    const apply = vi.fn().mockResolvedValue(configApplyResult(gatewayKey, REV_2));
    renderScreen(
      makeClient({
        operations: {
          'diagnostics.app': vi
            .fn()
            .mockResolvedValue({ ...GATEWAY_DIAGNOSTICS, gateway: diagnostics }),
          'config.read': read,
          'config.apply': apply,
        },
      })
    );
    return { user: userEvent.setup(), read, apply };
  }

  function expectMaskedSource(dialog: HTMLElement) {
    expect(dialog).not.toHaveTextContent(maskedModel);
    const fields = dialog.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      'input, textarea'
    );
    for (const field of Array.from(fields)) {
      expect(field.value).not.toContain(maskedModel);
      if (field.value.includes('[redacted]'))
        expect.soft(field.disabled || field.readOnly).toBe(true);
    }
  }

  const routeEntry = (id: string, providerModel = 'gpt-demo') => ({
    id,
    providerProfileId: 'provider_demo',
    providerModel,
  });

  async function editAcrossRead(
    editor: 'route' | 'transcription chain' | 'metadata',
    original: object
  ) {
    const user = userEvent.setup();
    const metadata = editor === 'metadata';
    const key: ConfigEntityKey = metadata ? { ...gatewayKey, kind: 'model-catalog' } : gatewayKey;
    let head = configRead(key, REV_1, { ...original });
    const apply = vi.fn().mockResolvedValue(configApplyResult(key, REV_PROVIDER));
    const read = async (target: ConfigEntityKey) =>
      target.kind === key.kind ? head : defaultProviderRead(target);
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
        'config.read': metadata ? withGateway(read) : vi.fn(({ key }) => read(key)),
        'config.apply': apply,
      },
    });
    renderScreen(client);
    const reopen = async () =>
      user.click(
        await screen.findByRole('button', {
          name: metadata ? 'Edit metadata openai / gpt-demo' : `Edit ${editor}`,
        })
      );
    await reopen();
    const fieldName = metadata ? 'Extension metadata JSON' : 'Ordered routes JSON';
    await screen.findByLabelText(fieldName);
    const save = () =>
      screen.getByRole('button', {
        name: metadata
          ? 'Save extension'
          : editor === 'route'
            ? 'Save routes'
            : 'Save transcription chain',
      });
    const validate = vi.mocked(client.operations['config.validate']);
    return {
      user,
      apply,
      validate,
      save,
      reopen,
      field: () => screen.getByLabelText<HTMLTextAreaElement>(fieldName),
      async compare(document: object) {
        head = configRead(key, REV_2, { ...document });
        await user.click(screen.getByRole('button', { name: 'Reload source revision' }));
        const comparison = await screen.findByRole('region', { name: 'Review current state' });
        expect(screen.getByRole('dialog')).toHaveTextContent(REV_2);
        return comparison;
      },
      async submit(expected: object, prior = 0) {
        expect(save()).toBeEnabled();
        await user.click(save());
        await waitFor(() => expect(apply).toHaveBeenCalledTimes(prior + 1));
        expect(validate).toHaveBeenCalledTimes(prior + 1);
        const checked = validate.mock.calls[prior]![0];
        const sent = apply.mock.calls[prior]![0];
        expect(checked.expectedRevisionId).toBe(REV_2);
        expect(sent).toMatchObject({
          key,
          expectedReadSet: baseSet(REV_2),
          remove: false,
          requestId: expect.any(String),
        });
        if (prior) expect(sent.requestId).not.toBe(apply.mock.calls[0]![0].requestId);
        for (const request of [checked, sent]) {
          expect(JSON.stringify(request)).not.toContain('[redacted]');
          expect(JSON.parse(request.text!)).toEqual(expected);
        }
      },
    };
  }

  for (const editor of ['route', 'transcription chain', 'metadata'] as const) {
    it.each(['while editing', 'after leaving a lost save'])(
      `keeps written text over a newer version with hidden values in ${editor} %s`,
      async (order) => {
        const metadata = editor === 'metadata';
        const source = (value: unknown, newer: boolean) => {
          if (metadata)
            return {
              schemaVersion: 1,
              providers: {
                openai: { models: { 'gpt-demo': value } },
                other: { models: { other: { family: newer ? maskedModel : 'visible' } } },
              },
            };
          const other = [routeEntry('untouched', newer ? maskedModel : 'gpt-demo')];
          return {
            ...gateway,
            logicalModels: [
              {
                ...model,
                routes: editor === 'route' ? value : other,
                routing: { strategy: newer ? 'rotate' : 'order' },
              },
            ],
            transcription: {
              routes: editor === 'transcription chain' ? value : other,
              routing: { autoFailover: !newer },
            },
          };
        };
        const editorView = await editAcrossRead(
          editor,
          source(metadata ? { family: 'initial' } : [routeEntry('initial')], false)
        );
        const mine = JSON.stringify(metadata ? { family: 'mine' } : [routeEntry('mine')]);
        fireEvent.change(editorView.field(), { target: { value: mine } });
        const lost = order === 'after leaving a lost save';
        if (lost) {
          editorView.apply.mockRejectedValueOnce(new TypeError('Failed to fetch'));
          await editorView.user.click(editorView.save());
          await screen.findByText(unknownOutcome.setting);
          await editorView.user.click(
            within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' })
          );
          await leaveChange(editorView.user);
          await editorView.reopen();
          await waitFor(() => expect(editorView.field()).toHaveValue(mine));
        }
        const comparison = await editorView.compare(
          source(metadata ? { family: maskedModel } : [routeEntry('new', maskedModel)], true)
        );
        expectMaskedSource(document.body);
        expect(comparison).toHaveTextContent(/hidden/i);
        await editorView.user.click(
          within(comparison).getByRole('button', { name: 'Keep my draft on newer version' })
        );
        expect(editorView.field()).toHaveValue(mine);
        expect(editorView.field()).toBeEnabled();
        const final = metadata ? { family: 'edited' } : [routeEntry('edited')];
        await editorView.user.clear(editorView.field());
        await editorView.user.paste(JSON.stringify(final));
        expect(editorView.field()).toHaveValue(JSON.stringify(final));
        await editorView.submit(source(final, true), lost ? 1 : 0);
      }
    );
  }

  it.each(['strategy', 'manual choice', 'failover'] as const)(
    'sends no display text when hidden routes become readable after editing only %s',
    async (control) => {
      const manual = control === 'manual choice';
      const chain = control === 'failover';
      const hidden = [routeEntry('first', maskedModel), routeEntry('second')];
      const editorView = await editAcrossRead(chain ? 'transcription chain' : 'route', {
        ...gateway,
        logicalModels: [
          {
            ...model,
            routes: hidden,
            routing: manual ? { strategy: 'manual', pick: 'first' } : { strategy: 'order' },
          },
        ],
        transcription: { routes: hidden, routing: { autoFailover: true } },
      });
      if (manual) {
        const field = screen.getByLabelText(/Pinned direct member id/);
        await editorView.user.clear(field);
        await editorView.user.type(field, 'second');
      } else if (chain) {
        await editorView.user.click(screen.getByRole('switch', { name: 'Automatic failover' }));
      } else {
        await editorView.user.click(screen.getByRole('button', { name: /Routing strategy/ }));
        await editorView.user.click(await screen.findByRole('option', { name: 'Rotate' }));
      }
      const routes = [routeEntry('new'), routeEntry('second', 'gpt-strong')];
      const newer = {
        ...gateway,
        logicalModels: [
          {
            ...model,
            routes,
            routing: manual ? { strategy: 'manual', pick: 'new' } : { strategy: 'smart' },
          },
        ],
        transcription: { routes, routing: { autoFailover: true } },
      };
      const comparison = await editorView.compare(newer);
      await editorView.user.click(
        within(comparison).getByRole('button', { name: 'Keep my draft on newer version' })
      );
      expect(JSON.parse(editorView.field().value)).toEqual(routes);
      await editorView.submit({
        ...gateway,
        logicalModels: [
          {
            ...model,
            routes,
            routing: manual
              ? { strategy: 'manual', pick: 'second' }
              : { strategy: chain ? 'smart' : 'rotate' },
          },
        ],
        transcription: { routes, routing: { autoFailover: !chain } },
      });
    }
  );

  it('waits when a kept manual choice no longer applies', async () => {
    const editorView = await editAcrossRead('route', {
      ...gateway,
      logicalModels: [
        {
          ...model,
          routes: [routeEntry('first', maskedModel), routeEntry('second')],
          routing: { strategy: 'manual', pick: 'first' },
        },
      ],
    });
    const field = screen.getByLabelText(/Pinned direct member id/);
    await editorView.user.clear(field);
    await editorView.user.type(field, 'second');
    const comparison = await editorView.compare({
      ...gateway,
      logicalModels: [{ ...model, routes: 'preset', routing: { strategy: 'order' } }],
    });
    await editorView.user.click(
      within(comparison).getByRole('button', { name: 'Keep my draft on newer version' })
    );
    const choice = screen.getByLabelText(/Pinned direct member id/);
    expect(choice).toHaveValue('second');
    expect(screen.getByRole('dialog')).toHaveTextContent(
      /(choice|pick|member).*(preset|no longer|not available)|preset.*(choice|pick|member)/i
    );
    expect(editorView.save()).toBeDisabled();
    expect(editorView.validate).not.toHaveBeenCalled();
    expect(editorView.apply).not.toHaveBeenCalled();
    await editorView.user.clear(choice);
    await editorView.submit({
      ...gateway,
      logicalModels: [{ ...model, routes: 'preset', routing: { strategy: 'manual' } }],
    });
  });

  it.each(['route', 'transcription chain'])(
    'preserves the exact masked %s members when only routing controls change',
    async (editor) => {
      const routes = [
        { id: 'primary', providerProfileId: 'provider_demo', providerModel: maskedModel },
      ];
      const original = {
        ...gateway,
        logicalModels: [{ ...model, routes, routing: { strategy: 'order' } }],
        transcription: { routes, routing: { autoFailover: true } },
      };
      const { user, apply } = openGateway(original);
      await user.click(await screen.findByRole('button', { name: `Edit ${editor}` }));
      const dialog = await screen.findByRole('dialog');
      const expected = structuredClone(original);
      if (editor === 'route') {
        await user.click(await screen.findByRole('button', { name: /Routing strategy/ }));
        await user.click(await screen.findByRole('option', { name: 'Manual' }));
        expected.logicalModels[0]!.routing.strategy = 'manual';
      } else {
        await user.click(await screen.findByRole('switch', { name: 'Automatic failover' }));
        expected.transcription.routing.autoFailover = false;
      }
      const save = editor === 'route' ? 'Save routes' : 'Save transcription chain';
      expectMaskedSource(dialog);
      expect.soft(dialog).toHaveTextContent(/Configuration/);
      await user.click(screen.getByRole('button', { name: save }));
      await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
      const request = apply.mock.calls[0]![0];
      expect(request).toMatchObject({
        key: gatewayKey,
        expectedReadSet: baseSet(REV_1),
      });
      expect(JSON.parse(request.text)).toEqual(expected);
    }
  );

  it('keeps masked metadata out of editable fields and directs the person to Configuration', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
        'config.read': withGateway(async (key) =>
          key.kind === 'model-catalog'
            ? configRead(key, REV_1, {
                schemaVersion: 1,
                providers: { openai: { models: { 'gpt-demo': { family: maskedModel } } } },
              })
            : defaultProviderRead(key)
        ),
      },
    });
    renderScreen(client);
    await user.click(
      await screen.findByRole('button', { name: 'Edit metadata openai / gpt-demo' })
    );
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(`Read revision: ${REV_1}`);
    expectMaskedSource(dialog);
    expect(dialog).toHaveTextContent(/Configuration/);
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
  });

  it('offers retry for missing routes and retains edits across an invalid refresh', async () => {
    const invalid = { ...gateway, logicalModels: [model] };
    const { user, read, apply } = openGateway(invalid);
    await user.click(await screen.findByRole('button', { name: 'Edit route' }));
    const dialog = within(await screen.findByRole('dialog'));
    const error = /authored source is invalid|route is missing/i;
    expect(await dialog.findByText(error)).toBeVisible();
    expect(dialog.queryByLabelText('Ordered routes JSON')).not.toBeInTheDocument();
    read.mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
      key.kind === 'gateway'
        ? configRead(gatewayKey, REV_2, { ...gateway, logicalModels: [{ ...model, routes: [] }] })
        : defaultProviderRead(key)
    );
    await user.click(dialog.getByRole('button', { name: 'Try again' }));
    const draft = JSON.stringify([
      { id: 'mine', providerProfileId: 'provider_demo', providerModel: 'gpt-demo' },
    ]);
    fireEvent.change(await dialog.findByLabelText('Ordered routes JSON'), {
      target: { value: draft },
    });
    read.mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
      key.kind === 'gateway'
        ? configRead(gatewayKey, REV_GATEWAY, invalid)
        : defaultProviderRead(key)
    );
    await user.click(dialog.getByRole('button', { name: 'Reload source revision' }));
    expect(await dialog.findByText(error)).toBeVisible();
    expect(dialog.getByLabelText('Ordered routes JSON')).toHaveValue(draft);
    const save = dialog.queryByRole('button', { name: 'Save routes' });
    if (save) expect(save).toBeDisabled();
    expect(apply).not.toHaveBeenCalled();
  });

  it.each([
    { authored: 'off', active: null, shown: 'Summarizer', next: 'Off' },
    { authored: undefined, active: 'off', shown: 'Off', next: 'Summarizer' },
  ])(
    'distinguishes the title model named off from absence when the picker shows $shown',
    async ({ authored, active, shown, next }) => {
      const title = { ...model, id: 'off', displayName: 'Summarizer', routes: [] };
      const original = { ...gateway, logicalModels: [title] };
      const { user, apply } = openGateway(
        authored ? { ...original, titleLogicalModelId: authored } : original,
        {
          ...GATEWAY_DIAGNOSTICS.gateway,
          titleModelId: active,
          defaultModelId: title.id,
          models: [
            {
              ...GATEWAY_DIAGNOSTICS.gateway.models[0],
              id: title.id,
              displayName: title.displayName,
            },
          ],
        }
      );
      const picker = await screen.findByRole('button', { name: /Title model/ });
      expect(picker).toHaveTextContent(shown);
      expect(screen.getByText(`Active title model: ${next}`)).toBeVisible();
      const save = screen.getByRole('button', { name: 'Save title model' });
      expect(save).toBeDisabled();
      await user.click(picker);
      await user.click(await screen.findByRole('option', { name: next }));
      await user.click(save);
      await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
      const request = apply.mock.calls[0]![0];
      expect(request.expectedReadSet).toEqual(baseSet(REV_1));
      expect(JSON.parse(request.text)).toEqual(
        authored ? original : { ...original, titleLogicalModelId: 'off' }
      );
    }
  );
});

describe('Gateway dependency and routing completion', () => {
  const gatewayKey: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'gateway',
    instanceId: 'default',
  };
  const presetKey: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'model-presets',
    instanceId: 'default',
  };
  const catalogKey: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'model-catalog',
    instanceId: 'default',
  };

  it.each([
    { source: 'a routing block', authored: { routing: { strategy: 'manual' } } },
    { source: 'no routing block', authored: {} },
  ])(
    'edits primary, ordered backups and routing strategy of a model with $source through config.validate and config.apply',
    async ({ authored }) => {
      const user = userEvent.setup();
      const original = {
        schemaVersion: 1,
        enabled: true,
        requiredFeatures: ['openkit.gateway-routing.v1'],
        logicalModels: [
          {
            id: 'tier',
            displayName: 'Tier',
            contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
            routes: GATEWAY_DIAGNOSTICS.gateway.models[0]!.routes,
            ...authored,
          },
        ],
      };
      const apply = vi.fn().mockResolvedValue(configApplyResult(gatewayKey, REV_2));
      const client = makeClient({
        operations: {
          'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
          'config.read': vi
            .fn()
            .mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
              key.kind === 'gateway'
                ? configRead(gatewayKey, REV_1, original)
                : defaultProviderRead(key)
            ),
          'config.apply': apply,
        },
      });
      renderScreen(client);
      await user.click(await screen.findByRole('button', { name: 'Edit route' }));
      const routes = await screen.findByLabelText('Ordered routes JSON');
      await user.clear(routes);
      const edited = [
        { id: 'primary', providerProfileId: 'provider_demo', providerModel: 'gpt-demo' },
        { id: 'backup', providerProfileId: 'provider_codex', providerModel: 'gpt-demo' },
      ];
      await user.paste(JSON.stringify(edited));
      await user.click(screen.getByRole('button', { name: /Routing strategy/ }));
      await user.click(screen.getByRole('option', { name: 'Order' }));
      await user.click(screen.getByRole('button', { name: 'Save routes' }));
      await waitFor(() => expect(apply).toHaveBeenCalled());
      const request = apply.mock.calls[0]![0];
      expect(request).toMatchObject({
        key: gatewayKey,
        expectedReadSet: baseSet(REV_1),
      });
      expect(JSON.parse(request.text).logicalModels[0]).toMatchObject({
        routes: edited,
        routing: { strategy: 'order' },
      });
      expect(JSON.parse(request.text).logicalModels[0].routing).not.toHaveProperty('autoFailover');
      expect(client.operations['config.validate']).toHaveBeenCalledBefore(apply);
      expect(await screen.findByText(`Saved revision: ${REV_2}`)).toBeInTheDocument();
      expect(screen.getByText('Applies to new turns')).toBeInTheDocument();
    }
  );

  it('shows the preset tier note, hides manual pick, and saves routes: "preset" cleanly', async () => {
    const user = userEvent.setup();
    const original = {
      schemaVersion: 1,
      enabled: true,
      requiredFeatures: ['openkit.gateway-routing.v1'],
      logicalModels: [
        {
          id: 'tier',
          displayName: 'Tier',
          contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
          routes: 'preset',
          routing: { strategy: 'manual', pick: 'stale-member' },
        },
      ],
    };
    const apply = vi.fn().mockResolvedValue(configApplyResult(gatewayKey, REV_2));
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
        'config.read': vi
          .fn()
          .mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
            key.kind === 'gateway'
              ? configRead(gatewayKey, REV_1, original)
              : defaultProviderRead(key)
          ),
        'config.apply': apply,
      },
    });
    renderScreen(client);
    await user.click(await screen.findByRole('button', { name: 'Edit route' }));
    expect(
      await screen.findByText(
        /OpenKit chooses the models for this name from the default model preset and the providers you connected/i
      )
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('Pinned direct member id (optional)')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save routes' }));
    await waitFor(() => expect(apply).toHaveBeenCalled());
    const saved = JSON.parse(apply.mock.calls[0]![0].text).logicalModels[0];
    expect(saved.routes).toBe('preset');
    expect(saved.routing).toEqual({ strategy: 'manual' });
  });

  it('shows preset entry active and unused reasons (including unknown future reason as "not used") and edits the preset tier structurally without a raw JSON editor', async () => {
    const user = userEvent.setup();
    const diagnosticsWithPresets = {
      ...GATEWAY_DIAGNOSTICS,
      gateway: {
        ...GATEWAY_DIAGNOSTICS.gateway,
        models: [
          {
            id: 'core',
            displayName: 'Core',
            capabilities: ['chat-completions', 'responses', 'tool-calling'],
            routes: [
              {
                id: 'preset:openai:gpt-6.2-sol',
                providerProfileId: 'openai',
                providerModel: 'gpt-6.2-sol',
                available: true,
                unavailableReason: null,
              },
            ],
            presetEntries: [
              { provider: 'openai', model: 'gpt-6.2-sol', status: 'active' as const },
              {
                provider: 'openai-codex',
                model: 'gpt-6.2-sol',
                status: 'unused' as const,
                reason: 'provider_temporarily_unavailable',
              },
              {
                provider: 'anthropic',
                model: 'claude-sonnet-4-6',
                status: 'unused' as const,
                reason: 'provider_not_connected',
              },
              {
                provider: 'google',
                model: 'gemini-3-flash',
                status: 'unused' as const,
                reason: 'future_unseen_reason',
              },
            ],
          },
        ],
      },
    };
    const presetDoc = {
      schemaVersion: 1,
      tiers: {
        pro: [{ provider: 'openai', model: 'gpt-6.3-astra' }],
        core: [
          { provider: 'openai', model: 'gpt-6.2-sol' },
          { provider: 'anthropic', model: 'claude-sonnet-4-6' },
        ],
        flash: [{ provider: 'openai', model: 'gpt-6.1-terra' }],
        lite: [{ provider: 'openai', model: 'gpt-6-luna' }],
      },
    };
    const apply = vi.fn().mockResolvedValue(configApplyResult(presetKey, REV_2));
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(diagnosticsWithPresets),
        'config.read': withGateway(async (key) =>
          key.kind === 'model-presets'
            ? configRead(presetKey, REV_1, presetDoc)
            : defaultProviderRead(key)
        ),
        'config.apply': apply,
      },
    });
    renderScreen(client);
    expect(await screen.findByText(/openai · gpt-6\.2-sol — active/)).toBeInTheDocument();
    expect(
      screen.getByText(/openai-codex · gpt-6\.2-sol — not used: temporarily unavailable/)
    ).toBeInTheDocument();
    expect(screen.getByText(/not used: provider not connected/)).toBeInTheDocument();
    expect(screen.getByText(/google · gemini-3-flash — not used$/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Edit preset' }));
    expect(await screen.findByRole('button', { name: 'Add model' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /JSON|source/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Move up Backup 1' }));
    await user.click(screen.getByRole('button', { name: 'Add model' }));
    await user.click(screen.getByRole('button', { name: 'Remove Backup 2' }));

    await user.click(screen.getByRole('button', { name: 'Save preset' }));
    await waitFor(() => expect(apply).toHaveBeenCalled());
    expect(apply.mock.calls[0]![0]).toMatchObject({
      key: presetKey,
      expectedReadSet: baseSet(REV_1),
    });
    const savedPreset = JSON.parse(apply.mock.calls[0]![0].text);
    expect(savedPreset.tiers.core).toEqual([
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      { provider: 'openai', model: 'gpt-6.2-sol' },
    ]);
    expect(await screen.findByText(`Saved revision: ${REV_2}`)).toBeInTheDocument();
    expect(screen.getByText('Applies to new turns')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reload configuration/i })).toBeNull();
  });

  it.each([
    ['absent', null, null],
    ['removed head', `sha256:${'9'.repeat(64)}`, true],
  ] as const)(
    'creates model-presets cleanly from the preset editor when %s (keeping expectedRevisionId exact)',
    async (_label, headRevisionId, isRemoved) => {
      const user = userEvent.setup();
      const diagnosticsWithPresets = {
        ...GATEWAY_DIAGNOSTICS,
        gateway: {
          ...GATEWAY_DIAGNOSTICS.gateway,
          models: [
            {
              id: 'core',
              displayName: 'Core',
              capabilities: ['chat-completions', 'responses', 'tool-calling'],
              routes: [],
              presetEntries: [
                {
                  provider: 'openai',
                  model: 'gpt-6.2-sol',
                  status: 'unused' as const,
                  reason: 'provider_not_connected',
                },
              ],
            },
          ],
        },
      };
      const apply = vi.fn().mockResolvedValue(configApplyResult(presetKey, REV_2));
      const client = makeClient({
        operations: {
          'diagnostics.app': vi.fn().mockResolvedValue(diagnosticsWithPresets),
          'config.read': withGateway(async (key) => {
            if (key.kind !== 'model-presets') return defaultProviderRead(key);
            if (!headRevisionId) return configRead(presetKey, null, null);
            return {
              key: presetKey,
              targetGeneration: TARGET_GEN,
              readSet: baseSet(headRevisionId),
              currentRevisionId: headRevisionId,
              selectedRevision: {
                key: presetKey,
                revisionId: headRevisionId,
                predecessorId: REV_1,
                documentDigest: headRevisionId,
                documentVersion: 1,
                schemaVersion: 1,
                origin: 'publication' as const,
                removed: Boolean(isRemoved),
                publishedAt: TIMESTAMP,
                decisionId: 'dec_rm',
                auditEventId: 'aud_rm',
                reason: 'Removed',
              },
              document: null,
            };
          }),
          'config.apply': apply,
        },
      });
      renderScreen(client);
      await user.click(await screen.findByRole('button', { name: 'Edit preset' }));
      await user.click(await screen.findByRole('button', { name: 'Add model' }));
      await user.type(screen.getByLabelText('Provider, Primary'), 'openai');
      await user.type(screen.getByLabelText('Model, Primary'), 'gpt-6.2-sol');
      await user.click(screen.getByRole('button', { name: 'Save preset' }));
      await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
      expect(apply.mock.calls[0]![0]).toMatchObject({
        key: presetKey,
        expectedReadSet: baseSet(headRevisionId),
        remove: false,
      });
      expect(JSON.parse(apply.mock.calls[0]![0].text).tiers.core).toEqual([
        { provider: 'openai', model: 'gpt-6.2-sol' },
      ]);
    }
  );

  it('preserves untouched secret-like preset values on reorder without displaying raw private text or saving [redacted]', async () => {
    const user = userEvent.setup();
    const diagnostics = {
      ...GATEWAY_DIAGNOSTICS,
      gateway: {
        ...GATEWAY_DIAGNOSTICS.gateway,
        models: [
          {
            id: 'core',
            displayName: 'Core',
            capabilities: [],
            routes: [],
            presetEntries: [
              { provider: 'openai', model: 'gpt-6.2-sol', status: 'active' as const },
              { provider: 'openrouter', model: 'example/sk-model', status: 'unused' as const },
            ],
          },
        ],
      },
    };
    const originalDoc = {
      schemaVersion: 1,
      tiers: {
        pro: [],
        core: [
          { provider: 'openai', model: 'gpt-6.2-sol' },
          { provider: 'openrouter', model: 'example/sk-model' },
        ],
        flash: [],
        lite: [],
      },
      extensions: { teamNote: 'keep-me' },
    };
    const apply = vi.fn().mockResolvedValue(configApplyResult(presetKey, REV_2));
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(diagnostics),
        'config.read': withGateway(async (key) =>
          key.kind === 'model-presets'
            ? configRead(presetKey, REV_1, originalDoc)
            : defaultProviderRead(key)
        ),
        'config.apply': apply,
      },
    });
    renderScreen(client);
    await user.click(await screen.findByRole('button', { name: 'Edit preset' }));
    await screen.findByRole('button', { name: 'Move up Backup 1' });
    expect(screen.getByLabelText('Model, Backup 1')).not.toHaveValue('example/sk-model');

    await user.click(screen.getByRole('button', { name: 'Move up Backup 1' }));
    await user.click(screen.getByRole('button', { name: 'Save preset' }));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    const saved = JSON.parse(apply.mock.calls[0]![0].text);
    expect(saved.tiers.core).toEqual([
      { provider: 'openrouter', model: 'example/sk-model' },
      { provider: 'openai', model: 'gpt-6.2-sol' },
    ]);
    expect(saved.extensions).toEqual({ teamNote: 'keep-me' });
  });

  it.each([
    {
      label: 'missing tiers object',
      doc: { schemaVersion: 1 },
    },
    {
      label: 'extra entry field',
      doc: {
        schemaVersion: 1,
        tiers: {
          pro: [],
          core: [{ provider: 'openai', model: 'a', endpoint: 'https://x.test' }],
          flash: [],
          lite: [],
        },
      },
    },
  ])(
    'refuses structured preset editing on $label and directs to Configuration without silently rewriting',
    async ({ doc }) => {
      const user = userEvent.setup();
      const diagnostics = {
        ...GATEWAY_DIAGNOSTICS,
        gateway: {
          ...GATEWAY_DIAGNOSTICS.gateway,
          models: [
            {
              id: 'core',
              displayName: 'Core',
              capabilities: [],
              routes: [],
              presetEntries: [],
            },
          ],
        },
      };
      const apply = vi.fn();
      const client = makeClient({
        operations: {
          'diagnostics.app': vi.fn().mockResolvedValue(diagnostics),
          'config.read': withGateway(async (key) =>
            key.kind === 'model-presets'
              ? configRead(presetKey, REV_1, doc)
              : defaultProviderRead(key)
          ),
          'config.apply': apply,
        },
      });
      renderScreen(client);
      await user.click(await screen.findByRole('button', { name: 'Edit preset' }));
      expect(await screen.findByText(/Inspect Model presets in Configuration/i)).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Save preset' })).not.toBeInTheDocument();
      expect(apply).not.toHaveBeenCalled();
    }
  );

  // A-STO-43 and DESIGN.md §9.12. A read retry observes the setting. It cannot authorize a second write.
  it.each(['automatic read', 'Try again after 503'])(
    'starts a later save from the preset that is shown, not from the one saved before on %s',
    async (observation) => {
      const user = userEvent.setup();
      const first = { provider: 'openai', model: 'gpt-6.2-sol' };
      const backup = { provider: 'anthropic', model: 'claude-sonnet-4-6' };
      const other = { provider: 'google', model: 'gemini-3-flash' };
      const revA = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const revB = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const revC = 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
      const revD = 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
      const diagnostics = {
        ...GATEWAY_DIAGNOSTICS,
        gateway: {
          ...GATEWAY_DIAGNOSTICS.gateway,
          models: [
            {
              id: 'core',
              displayName: 'Core',
              capabilities: [],
              routes: [],
              presetEntries: [
                { ...first, status: 'active' },
                { ...backup, status: 'unused' },
              ],
            },
          ],
        },
      };
      function preset(revisionId: string, core: (typeof first)[], pro: (typeof first)[] = []) {
        return configRead(presetKey, revisionId, {
          schemaVersion: 1,
          tiers: { pro, core, flash: [], lite: [] },
        });
      }
      const latest = preset(revC, [other], [backup]);
      const readPreset = vi.fn().mockResolvedValueOnce(preset(revA, [first, backup]));
      if (observation !== 'automatic read')
        readPreset.mockRejectedValueOnce(new ApiCallError(503, 'private-source-error'));
      readPreset.mockResolvedValue(latest);
      const apply = vi
        .fn()
        .mockResolvedValueOnce(configApplyResult(presetKey, revB))
        .mockResolvedValue(configApplyResult(presetKey, revD));
      renderScreen(
        makeClient({
          operations: {
            'diagnostics.app': vi.fn().mockResolvedValue(diagnostics),
            'config.read': withGateway(async (key) =>
              key.kind === 'model-presets' ? readPreset(key) : defaultProviderRead(key)
            ),
            'config.apply': apply,
          },
        })
      );
      await user.click(await screen.findByRole('button', { name: 'Edit preset' }));
      await user.click(await screen.findByRole('button', { name: 'Move up Backup 1' }));
      const save = () => screen.getByRole('button', { name: 'Save preset' });
      await user.click(save());
      if (observation !== 'automatic read') {
        const dialog = within(screen.getByRole('dialog'));
        await user.click(await dialog.findByRole('button', { name: 'Try again' }));
      }
      await waitFor(() =>
        expect(readPreset).toHaveBeenCalledTimes(observation === 'automatic read' ? 2 : 3)
      );
      expect(apply).toHaveBeenCalledTimes(1);
      expect(apply.mock.calls[0]![0].expectedReadSet).toEqual(baseSet(revA));
      expect(JSON.parse(apply.mock.calls[0]![0].text).tiers.core).toEqual([backup, first]);
      await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent(revC));
      expect(screen.getByText(`Read revision: ${revC}`)).toBeVisible();
      expect(screen.getByLabelText('Provider, Primary')).toHaveValue(other.provider);
      expect(screen.getByLabelText('Model, Primary')).toHaveValue(other.model);
      expect(screen.queryByLabelText('Model, Backup 1')).toBeNull();
      expect(document.body).not.toHaveTextContent('private-source-error');
      const model = screen.getByLabelText('Model, Primary');
      await user.clear(model);
      await user.type(model, 'gemini-4-neon');
      await user.click(save());
      await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
      const saved = apply.mock.calls[1]![0];
      expect(saved.expectedReadSet).toEqual(baseSet(revC));
      expect(JSON.parse(saved.text).tiers).toEqual({
        core: [{ provider: 'google', model: 'gemini-4-neon' }],
        pro: [{ provider: 'anthropic', model: 'claude-sonnet-4-6' }],
        flash: [],
        lite: [],
      });
    }
  );

  it('keeps a refused metadata draft separate from the latest source until explicit discard', async () => {
    const user = userEvent.setup();
    const readRev1 = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
    const readRev2 = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
    const savedRev3 = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';
    const source = (revisionId: string, context: number) =>
      configRead(catalogKey, revisionId, {
        schemaVersion: 1,
        providers: {
          openai: { models: { 'gpt-demo': { limit: { context } } } },
          other: { models: { 'other-model': { limit: { context } } } },
        },
      });
    const readCatalog = vi.fn().mockResolvedValue(source(readRev1, 150000));
    const apply = vi
      .fn()
      .mockRejectedValueOnce(await coreFailure(409, 'config_revision_conflict', 'private-conflict'))
      .mockResolvedValue(configApplyResult(catalogKey, savedRev3));
    renderScreen(
      makeClient({
        operations: {
          'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
          'config.read': withGateway(async (key) =>
            key.kind === 'model-catalog' ? readCatalog(key) : defaultProviderRead(key)
          ),
          'config.apply': apply,
        },
      })
    );
    await user.click(
      await screen.findByRole('button', { name: 'Edit metadata openai / gpt-demo' })
    );
    const field = await screen.findByLabelText('Extension metadata JSON');
    const draft = '{"limit":{"context":200000}}';
    await user.clear(field);
    await user.paste(draft);
    const save = () => screen.getByRole('button', { name: 'Save extension' });
    readCatalog.mockResolvedValue(source(readRev2, 350000));
    await user.click(save());
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]![0].expectedReadSet).toEqual(baseSet(readRev1));
    expect(JSON.parse(apply.mock.calls[0]![0].text).providers).toEqual({
      openai: { models: { 'gpt-demo': JSON.parse(draft) } },
      other: { models: { 'other-model': { limit: { context: 150000 } } } },
    });
    expect(await screen.findByText(/setting changed|source revision changed/i)).toBeVisible();
    expect(screen.getByLabelText('Extension metadata JSON')).toHaveValue(draft);
    await user.click(screen.getByRole('button', { name: 'Reload source revision' }));
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(dialog).toHaveTextContent(readRev2));
    expect(screen.getByLabelText('Extension metadata JSON')).toHaveValue(draft);
    expect(save()).toBeDisabled();
    expect(dialog).toHaveTextContent('350000');
    expect(screen.getByText(`Read revision: ${readRev1}`)).toBeVisible();
    expect(apply).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: /discard edits and use latest/i }));
    expect(await screen.findByText(`Read revision: ${readRev2}`)).toBeVisible();
    const latest = screen.getByLabelText('Extension metadata JSON') as HTMLTextAreaElement;
    expect(JSON.parse(latest.value)).toEqual({ limit: { context: 350000 } });
    await user.clear(latest);
    await user.paste('{"reasoning":false}');
    await user.click(save());
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
    expect(apply.mock.calls[1]![0].expectedReadSet).toEqual(baseSet(readRev2));
    expect(JSON.parse(apply.mock.calls[1]![0].text).providers).toEqual({
      openai: { models: { 'gpt-demo': { reasoning: false } } },
      other: { models: { 'other-model': { limit: { context: 350000 } } } },
    });
    expect(document.body.textContent).not.toContain('private-conflict');
  });

  it('shows the authored title choice even when a different choice is active', async () => {
    const read = vi.fn().mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
      key.kind === 'gateway'
        ? configRead(gatewayKey, REV_1, {
            schemaVersion: 1,
            requiredFeatures: ['openkit.gateway-routing.v1'],
            titleLogicalModelId: 'tier',
            logicalModels: [],
          })
        : defaultProviderRead(key)
    );
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
        'config.read': read,
      },
    });
    renderScreen(client);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Title model/ })).toHaveTextContent('Tier')
    );
    expect(screen.getByText(/active.*off/i)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save title model' })).toBeDisabled();
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
  });

  it('submits the title edit against the setting shown before another administrator changed it', async () => {
    const user = userEvent.setup();
    const source = (revisionId: string, titleLogicalModelId?: string) =>
      configRead(gatewayKey, revisionId, {
        schemaVersion: 1,
        requiredFeatures: ['openkit.gateway-routing.v1'],
        ...(titleLogicalModelId ? { titleLogicalModelId } : {}),
        logicalModels: [],
        extensions: { note: revisionId },
      });
    const read = vi
      .fn()
      .mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
        key.kind === 'gateway' ? source(REV_1) : defaultProviderRead(key)
      );
    const apply = vi
      .fn()
      .mockRejectedValue(await coreFailure(409, 'config_revision_conflict', 'conflict'));
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
        'config.read': read,
        'config.apply': apply,
      },
    });
    renderScreen(client);
    await user.click(await screen.findByRole('button', { name: /Title model/ }));
    await user.click(await screen.findByRole('option', { name: 'Tier' }));
    read.mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
      key.kind === 'gateway' ? source(REV_2, 'other') : defaultProviderRead(key)
    );
    const save = screen.getByRole('button', { name: 'Save title model' });
    await user.click(save);
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    const submitted = apply.mock.calls[0]![0];
    expect(submitted.expectedReadSet).toEqual(baseSet(REV_1));
    expect(JSON.parse(submitted.text)).toEqual({
      schemaVersion: 1,
      requiredFeatures: ['openkit.gateway-routing.v1'],
      titleLogicalModelId: 'tier',
      logicalModels: [],
      extensions: { note: REV_1 },
    });
    expect(await screen.findByText(/setting changed/i)).toBeVisible();
    expect(screen.getByRole('button', { name: /Title model/ })).toHaveTextContent('Tier');
    expect(screen.getByRole('button', { name: 'Save title model' })).toBeDisabled();
  });

  it.each(['route', 'transcription chain'])(
    'keeps the %s controls together until the person discards their draft',
    async (editor) => {
      const user = userEvent.setup();
      const route = (id: string) => ({
        id,
        providerProfileId: 'provider_demo',
        providerModel: 'gpt-demo',
      });
      const source = (revisionId: string, label: string) =>
        configRead(gatewayKey, revisionId, {
          schemaVersion: 1,
          requiredFeatures: ['openkit.gateway-routing.v1'],
          logicalModels: [
            {
              id: 'tier',
              routes: [route(label)],
              routing: { strategy: 'manual', pick: label },
            },
          ],
          transcription: {
            routes: [route(label)],
            routing: { autoFailover: label === 'initial' },
          },
        });
      const read = vi
        .fn()
        .mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
          key.kind === 'gateway' ? source(REV_1, 'initial') : defaultProviderRead(key)
        );
      const apply = vi.fn().mockResolvedValue(configApplyResult(gatewayKey, REV_GATEWAY));
      renderScreen(
        makeClient({
          operations: {
            'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
            'config.read': read,
            'config.apply': apply,
          },
        })
      );
      await user.click(await screen.findByRole('button', { name: `Edit ${editor}` }));
      const routing = editor === 'route';
      const save = () =>
        screen.getByRole('button', { name: routing ? 'Save routes' : 'Save transcription chain' });
      const field = () => screen.getByLabelText('Ordered routes JSON') as HTMLTextAreaElement;
      await screen.findByLabelText('Ordered routes JSON');
      const draft = JSON.stringify([route('mine')]);
      fireEvent.change(field(), { target: { value: draft } });
      read.mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
        key.kind === 'gateway' ? source(REV_2, 'replacement') : defaultProviderRead(key)
      );
      await user.click(screen.getByRole('button', { name: 'Reload source revision' }));
      const dialog = screen.getByRole('dialog');
      await waitFor(() => expect(dialog).toHaveTextContent('replacement'));
      expect(field()).toHaveValue(draft);
      expect(save()).toBeDisabled();
      expect(apply).not.toHaveBeenCalled();
      expect(dialog).toHaveTextContent(/setting changed/i);
      await user.click(screen.getByRole('button', { name: /discard edits and use latest/i }));
      await waitFor(() => expect(JSON.parse(field().value)).toEqual([route('replacement')]));
      if (routing) {
        expect(screen.getByRole('button', { name: /Routing strategy/ })).toHaveTextContent(
          'Manual'
        );
        expect(screen.getByLabelText(/Pinned direct member id/)).toHaveValue('replacement');
      } else {
        expect(screen.getByRole('switch', { name: 'Automatic failover' })).not.toBeChecked();
      }
      const routes = [route('replacement'), route('extra')];
      fireEvent.change(field(), { target: { value: JSON.stringify(routes) } });
      await user.click(save());
      await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
      const saved = apply.mock.calls[0]![0];
      expect(saved.expectedReadSet).toEqual(baseSet(REV_2));
      const expected = structuredClone(source(REV_2, 'replacement').document!);
      (routing
        ? (expected.logicalModels as Array<{ routes: unknown }>)[0]!
        : (expected.transcription as { routes: unknown })).routes = routes;
      expect(JSON.parse(saved.text)).toEqual(expected);
    }
  );

  it('keeps guided step evidence when the new retained slot appears and retries only a failed post-login observation', async () => {
    const user = userEvent.setup();
    let created = false;
    const createdAccount = { ...CODEX_ACCOUNT, accountSlotId: 'secondary' };
    const listAccounts = vi
      .fn()
      .mockImplementation(
        ({ subscriptionProviderId: provider }: { subscriptionProviderId: string }) =>
          Promise.resolve({
            accounts:
              provider === 'openai-codex'
                ? created
                  ? [CODEX_ACCOUNT, createdAccount]
                  : [CODEX_ACCOUNT]
                : [],
          })
      );
    const status = vi
      .fn()
      .mockImplementation(({ accountSlotId: slot }: { accountSlotId: string }) =>
        slot === 'secondary'
          ? Promise.reject(new ApiCallError(403, 'private-status-denial'))
          : Promise.resolve(CODEX_ACCOUNT)
      );
    const startAccountLogin = vi
      .fn()
      .mockResolvedValue({ ...PENDING_ACCOUNT, accountSlotId: 'secondary' });
    const client = makeClient({
      operations: {
        'provider-subscription.account-list': listAccounts,
        'provider-subscription.account-create': vi.fn().mockImplementation(() => {
          created = true;
          return Promise.resolve(createdAccount);
        }),
        'provider-subscription.account-status': status,
        'provider-subscription.login-start': startAccountLogin,
      },
    });
    renderScreen(client);
    await user.type(await screen.findByLabelText('Setup Provider id'), 'codex-new');
    await user.type(screen.getByLabelText('Setup account slot'), 'secondary');
    await user.type(screen.getByLabelText('Setup models'), 'gpt-5');
    await user.click(screen.getByRole('button', { name: 'Add subscription Provider' }));
    expect(await screen.findByText(/Login observation: Access denied/)).toBeInTheDocument();
    const guided = document.getElementById('guided-subscription-setup') as HTMLElement;
    for (const step of ['Slot creation', 'Profile creation', 'Device login'])
      expect(within(guided).getByText(`${step}: completed`)).toBeInTheDocument();
    expect(within(guided).queryByText('Fresh')).not.toBeInTheDocument();
    expect(within(guided).queryByText('Retained')).not.toBeInTheDocument();
    status.mockResolvedValue({ ...PENDING_ACCOUNT, accountSlotId: 'secondary' });
    await user.click(screen.getByRole('button', { name: 'Retry login observation' }));
    expect(await screen.findByText('Login observation: completed')).toBeInTheDocument();
    expect(startAccountLogin).toHaveBeenCalledTimes(1);
    expect(client.operations['config.apply']).toHaveBeenCalledTimes(1);
    expect(client.operations['provider-subscription.account-create']).toHaveBeenCalledTimes(1);
  });

  // A-web-late-answer-D7
  it('ends the wait for a guided setup read, and its late answer creates nothing', async () => {
    const user = userEvent.setup();
    const createdAccount = { ...CODEX_ACCOUNT, accountSlotId: 'secondary' };
    const client = makeClient({
      operations: {
        'provider-subscription.account-create': vi.fn().mockResolvedValue(createdAccount),
        'provider-subscription.account-status': vi.fn().mockResolvedValue(createdAccount),
      },
    });
    const read = vi.mocked(client.operations['config.read']);
    const answer = read.getMockImplementation()!;
    const release = deferred<void>();
    let held = true;
    read.mockImplementation(async (input) => {
      if (held && input.key.kind === 'provider' && input.key.instanceId === 'codex-new')
        await release.promise;
      return answer(input);
    });
    renderScreen(client);
    await user.type(await screen.findByLabelText('Setup Provider id'), 'codex-new');
    await user.type(screen.getByLabelText('Setup account slot'), 'secondary');
    await user.type(screen.getByLabelText('Setup models'), 'gpt-5');
    const add = screen.getByRole('button', { name: 'Add subscription Provider' });
    await waitFor(() => expect(add).toBeEnabled());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(add);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000);
      });
    } finally {
      vi.useRealTimers();
    }
    const guided = within(document.getElementById('guided-subscription-setup')!);
    expect(guided.getByText('Slot creation: completed')).toBeVisible();
    const retry = await guided.findByRole('button', { name: 'Retry profile creation' });
    expect(retry).toBeEnabled();
    held = false;
    await act(async () => release.resolve());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
    await user.click(retry);
    await waitFor(() => expect(client.operations['config.apply']).toHaveBeenCalledOnce());
    expect(client.operations['provider-subscription.account-create']).toHaveBeenCalledOnce();
  });

  it('keeps typed diagnostics denial visible and retries only that read', async () => {
    const user = userEvent.setup();
    const getDiagnostics = vi
      .fn()
      .mockRejectedValueOnce(new ApiCallError(403, 'private-diagnostics-denial'))
      .mockResolvedValue(GATEWAY_DIAGNOSTICS);
    const client = makeClient({ operations: { 'diagnostics.app': getDiagnostics } });
    renderScreen(client);
    const denial = await screen.findByText(/Access denied: Gateway diagnostics/);
    await user.click(
      within(denial.closest('[role="alert"]')!).getByRole('button', { name: 'Try again' })
    );
    expect(await screen.findByRole('heading', { name: 'In use', level: 2 })).toBeInTheDocument();
    expect(getDiagnostics).toHaveBeenCalledTimes(2);
    expect(client.operations['provider-subscription.provider-list']).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain('private-diagnostics-denial');
  });

  it('retries an initially denied quota pair without refreshing another account', async () => {
    const user = userEvent.setup();
    const quota = vi
      .fn()
      .mockImplementation(
        ({ subscriptionProviderId: provider }: { subscriptionProviderId: string }) =>
          provider === 'openai-codex'
            ? Promise.reject(new ApiCallError(403, 'private-quota-denial'))
            : Promise.resolve(XAI_QUOTA)
      );
    const client = makeConnectedClient({
      operations: {
        'provider-subscription.account-list': vi
          .fn()
          .mockImplementation(
            ({ subscriptionProviderId: provider }: { subscriptionProviderId: string }) =>
              Promise.resolve({
                accounts: [{ ...LOGGED_IN_ACCOUNT, subscriptionProviderId: provider }],
              })
          ),
        'provider-subscription.account-quota': quota,
      },
    });
    renderScreen(client);
    const retry = await screen.findByRole('button', { name: 'Retry quota OpenAI Codex / primary' });
    quota.mockImplementation(
      ({ subscriptionProviderId: provider }: { subscriptionProviderId: string }) =>
        Promise.resolve(provider === 'openai-codex' ? CODEX_QUOTA : XAI_QUOTA)
    );
    await user.click(retry);
    expect(await screen.findByText('Primary 59.6% remaining')).toBeInTheDocument();
    expect(
      quota.mock.calls.filter(([{ subscriptionProviderId: provider }]) => provider === 'xai')
    ).toHaveLength(1);
  });
});

it('retries the source observation after a successful save without repeating the write', async () => {
  const user = userEvent.setup();
  const catalogKey: ConfigEntityKey = {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'model-catalog',
    instanceId: 'default',
  };
  const source = configRead(catalogKey, REV_1, { schemaVersion: 1, providers: {} });
  const readCatalog = vi
    .fn()
    .mockResolvedValueOnce(source)
    .mockRejectedValueOnce(new ApiCallError(403, 'private-source-denial'))
    .mockResolvedValue(configRead(catalogKey, REV_2, { schemaVersion: 1, providers: {} }));
  const apply = vi.fn().mockResolvedValue(configApplyResult(catalogKey, REV_2));
  const client = makeClient({
    operations: {
      'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
      'config.read': withGateway(async (key) =>
        key.kind === 'model-catalog' ? readCatalog(key) : defaultProviderRead(key)
      ),
      'config.apply': apply,
    },
  });
  renderScreen(client);
  await user.click(await screen.findByRole('button', { name: 'Edit metadata openai / gpt-demo' }));
  await screen.findByLabelText('Extension metadata JSON');
  await user.click(screen.getByRole('button', { name: 'Save extension' }));
  const failure = await screen.findByText(/Access denied: Source read/);
  expect(screen.getByText('Model metadata was saved.')).toBeVisible();
  expect(screen.queryByText(/Configuration save failed/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save extension' })).toBeDisabled();
  await user.click(
    within(failure.closest('[role="alert"]')!).getByRole('button', { name: 'Try again' })
  );
  expect(await screen.findByText(`Read revision: ${REV_2}`)).toBeInTheDocument();
  expect(apply).toHaveBeenCalledTimes(1);
  expect(readCatalog).toHaveBeenCalledTimes(3);
  expect(document.body.textContent).not.toContain('private-source-denial');
});

describe('Round 2 Gateway dependency recovery', () => {
  it.each([
    [
      'Slot creation',
      409,
      'provider_subscription_account_exists',
      'Provider subscription account already exists.',
    ],
    [
      'Profile creation',
      403,
      'human_session_required',
      'Only a signed-in person can do this. Sign in to OpenKit in the Web and do it there.',
    ],
    [
      'Device login',
      409,
      'provider_subscription_login_active',
      'A login interaction is already active for this account.',
    ],
    [
      'Slot creation',
      409,
      'idempotency_key_conflict',
      'slot creation failed. Inspect the owning configuration or account and retry explicitly.',
    ],
  ] as const)(
    'shows the reason at the refused setup step %s (%s %s)',
    async (step, status, code, expected) => {
      const user = userEvent.setup({ delay: null });
      const client = makeClient();
      const steps = [
        ['Slot creation', client.operations['provider-subscription.account-create']],
        ['Profile creation', client.operations['config.apply']],
        ['Device login', client.operations['provider-subscription.login-start']],
      ] as const;
      const failed = steps.findIndex(([name]) => name === step);
      const message = code === 'idempotency_key_conflict' ? 'Private slot detail' : expected;
      vi.mocked(steps[failed]![1]).mockRejectedValueOnce(await coreFailure(status, code, message));
      renderScreen(client);
      await user.type(await screen.findByLabelText('Setup Provider id'), 'codex-new');
      await user.type(screen.getByLabelText('Setup account slot'), 'secondary');
      await user.type(screen.getByLabelText('Setup models'), 'gpt-5');
      await user.click(screen.getByRole('button', { name: 'Add subscription Provider' }));
      const retry = await screen.findByRole('button', { name: `Retry ${step.toLowerCase()}` });
      const guided = within(document.getElementById('guided-subscription-setup')!);
      expect(guided.getByText(`${step}: ${expected}`)).toBeVisible();
      expect(document.body).not.toHaveTextContent('Private slot detail');
      expect(retry).toBeEnabled();
      for (const [index, [name, call]] of steps.entries()) {
        expect(call).toHaveBeenCalledTimes(index <= failed ? 1 : 0);
        if (index !== failed)
          expect(
            guided.getByText(`${name}: ${index < failed ? 'completed' : 'not started'}`)
          ).toBeVisible();
      }
      expect(guided.getByText('Login observation: not started')).toBeVisible();
      // A refused sign-in reads the account again. That read is not the observation step above.
      if (step !== 'Device login') {
        const statusReads = vi.mocked(client.operations['provider-subscription.account-status']);
        expect(statusReads.mock.calls.map(([input]) => input.accountSlotId)).not.toContain(
          'secondary'
        );
      }
    }
  );

  it.each([500, 403])(
    'retains completed setup and exact failed-step retry after diagnostics refresh fails with %s',
    async (status) => {
      const user = userEvent.setup();
      const getDiagnostics = vi
        .fn()
        .mockResolvedValueOnce(GATEWAY_DIAGNOSTICS)
        .mockRejectedValue(new ApiCallError(status, 'private-diagnostics-refresh'));
      const createAccount = vi
        .fn()
        .mockResolvedValue({ ...CODEX_ACCOUNT, accountSlotId: 'secondary' });
      const apply = vi
        .fn()
        .mockRejectedValue(await coreFailure(403, 'forbidden', 'private-profile-create'));
      const client = makeClient({
        operations: {
          'diagnostics.app': getDiagnostics,
          'config.apply': apply,
          'provider-subscription.account-create': createAccount,
        },
      });
      renderScreen(client);
      await user.type(await screen.findByLabelText('Setup Provider id'), 'codex-new');
      await user.type(screen.getByLabelText('Setup account slot'), 'secondary');
      await user.type(screen.getByLabelText('Setup models'), 'gpt-5');
      await user.click(screen.getByRole('button', { name: 'Add subscription Provider' }));
      const diagnosticsFailure = await screen.findByText(
        status === 403 ? /Access denied: Gateway diagnostics/ : "Couldn't load Gateway diagnostics."
      );
      await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
      const guided = document.getElementById('guided-subscription-setup') as HTMLElement;
      expect(within(guided).getByText('Slot creation: completed')).toBeInTheDocument();
      expect(within(guided).getByText(/Profile creation: Access denied/)).toBeInTheDocument();
      expect(within(guided).queryByText('Device login: completed')).not.toBeInTheDocument();
      expect(within(guided).queryByText('Fresh')).not.toBeInTheDocument();
      expect(within(guided).queryByText('Retained')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Review current state' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Retry profile creation' })).toBeDisabled();
      getDiagnostics.mockResolvedValue(GATEWAY_DIAGNOSTICS);
      await user.click(
        within(diagnosticsFailure.closest('[role="alert"]')!).getByRole('button', {
          name: 'Try again',
        })
      );
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Retry profile creation' })).toBeEnabled()
      );
      apply.mockImplementation(async ({ key }: { key: ConfigEntityKey }) =>
        configApplyResult(key, REV_2)
      );
      await user.click(screen.getByRole('button', { name: 'Retry profile creation' }));
      expect(await screen.findByText('Profile creation: completed')).toBeInTheDocument();
      expect(screen.getByText(`Profile saved revision: ${REV_2}`)).toBeInTheDocument();
      expect(client.operations['provider-subscription.account-create']).toHaveBeenCalledTimes(1);
      expect(apply).toHaveBeenCalledTimes(2);
      expect(apply.mock.calls[0]![0].text).toEqual(apply.mock.calls[1]![0].text);
      expect(apply.mock.calls[1]![0].requestId).not.toBe(apply.mock.calls[0]![0].requestId);
      expect(document.body.textContent).not.toMatch(
        /private-diagnostics-refresh|private-profile-create/
      );
    }
  );

  it('goes on with the profile after the account list could not be read for a saved slot', async () => {
    const user = userEvent.setup();
    const createAccount = vi
      .fn()
      .mockResolvedValue({ ...CODEX_ACCOUNT, accountSlotId: 'secondary' });
    const accounts = async ({
      subscriptionProviderId: provider,
    }: {
      subscriptionProviderId: string;
    }) => ({
      accounts: provider === 'openai-codex' ? [CODEX_ACCOUNT] : [],
    });
    const listAccounts = vi.fn(async (input: { subscriptionProviderId: string }) => {
      if (createAccount.mock.calls.length) throw new ApiCallError(403, 'private-account-list');
      return accounts(input);
    });
    const apply = vi.fn(async ({ key }: { key: ConfigEntityKey }) => configApplyResult(key, REV_2));
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
        'config.apply': apply,
        'provider-subscription.account-list': listAccounts,
        'provider-subscription.account-create': createAccount,
      },
    });
    renderScreen(client);
    await user.type(await screen.findByLabelText('Setup Provider id'), 'codex-new');
    await user.type(screen.getByLabelText('Setup account slot'), 'secondary');
    await user.type(screen.getByLabelText('Setup models'), 'gpt-5');
    await user.click(screen.getByRole('button', { name: 'Add subscription Provider' }));
    const guided = within(document.getElementById('guided-subscription-setup') as HTMLElement);
    expect(await guided.findByText('Slot creation: completed')).toBeVisible();
    expect(await guided.findByText(/Profile creation: Access denied/)).toBeVisible();
    expect(guided.queryByRole('button', { name: 'Retry slot creation' })).toBeNull();
    expect(guided.getByRole('button', { name: 'Retry profile creation' })).toBeDisabled();
    expect(apply).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('private-account-list');

    listAccounts.mockImplementation(accounts);
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    const retry = await screen.findByRole('button', { name: 'Retry profile creation' });
    await waitFor(() => expect(retry).toBeEnabled());
    await user.click(retry);
    expect(await screen.findByText('Profile creation: completed')).toBeVisible();
    expect(createAccount).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('discloses affected tiers and preserves removal and read retry when the bound slot is initially absent', async () => {
    const user = userEvent.setup();
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
        'provider-subscription.account-list': vi.fn().mockResolvedValue({ accounts: [] }),
      },
    });
    renderScreen(client);
    const card = await screen.findByRole('region', { name: 'Codex work' });
    expect(within(card).getByText(/Account slot openai-codex/)).toBeInTheDocument();
    expect(within(card).getByText(/Used by: Tier \(primary\)/)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Remove Provider' })).toBeEnabled();
    await user.click(within(card).getByRole('button', { name: 'Retry account slots' }));
    await waitFor(() =>
      expect(client.operations['provider-subscription.account-list']).toHaveBeenCalledTimes(4)
    );
    const tier = screen.getByRole('region', { name: 'Tier' });
    const members = within(tier).getAllByRole('listitem');
    expect(members[0]).toHaveTextContent('Primary');
    expect(members[0]).toHaveTextContent('Codex work');
    expect(members[1]).toHaveTextContent('Backup 1');
    expect(members[1]).toHaveTextContent('Demo provider');
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
  });

  it('retains affected tiers after account deletion with active profiles and ordered routes unchanged', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    let removed = false;
    const listAccounts = vi
      .fn()
      .mockImplementation(
        ({ subscriptionProviderId: provider }: { subscriptionProviderId: string }) =>
          Promise.resolve({
            accounts: provider === 'openai-codex' && !removed ? [CODEX_ACCOUNT] : [],
          })
      );
    const deleteAccount = vi.fn().mockImplementation(() => {
      removed = true;
      return Promise.resolve(null);
    });
    const client = makeClient({
      operations: {
        'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS),
        'provider-subscription.account-list': listAccounts,
        'provider-subscription.account-delete': deleteAccount,
      },
    });
    renderScreen(client);
    const card = await screen.findByRole('region', { name: 'Codex work' });
    await user.click(within(card).getByText('Account settings'));
    await user.click(within(card).getByRole('button', { name: 'Remove account' }));
    const warning = await screen.findByText(/Account slot openai-codex/);
    const absentCard = warning.closest('section')!;
    expect(within(absentCard).getByText(/Used by: Tier \(primary\)/)).toBeInTheDocument();
    expect(within(absentCard).getByRole('button', { name: 'Remove Provider' })).toBeEnabled();
    expect(within(absentCard).getByRole('button', { name: 'Retry account slots' })).toBeEnabled();
    expect(deleteAccount).toHaveBeenCalledExactlyOnceWith(
      {
        expectedReadSet: baseSet(REV_1),
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'primary',
      },
      { requestId: expect.any(String) }
    );
    const tier = screen.getByRole('region', { name: 'Tier' });
    const members = within(tier).getAllByRole('listitem');
    expect(members[0]).toHaveTextContent('Primary');
    expect(members[0]).toHaveTextContent('Codex work');
    expect(members[1]).toHaveTextContent('Backup 1');
    expect(members[1]).toHaveTextContent('Demo provider');
    expect(client.operations['config.apply']).not.toHaveBeenCalled();
  });

  it('moves focus to guided subscription setup from Set up', async () => {
    const user = userEvent.setup();
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const client = makeClient({
      operations: { 'diagnostics.app': vi.fn().mockResolvedValue(GATEWAY_DIAGNOSTICS) },
    });
    renderScreen(client);
    const setup = await screen.findByRole('button', { name: 'Set up xAI' });
    await user.click(setup);
    expect(document.getElementById('guided-subscription-setup')).toHaveFocus();
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('shows the Core invitation once, keeps an empty tier editable and leaves a working default alone', async () => {
    const empty = {
      id: 'core',
      displayName: 'Core',
      capabilities: [],
      routing: { strategy: 'order' },
      routes: [],
    };
    const show = (modelNotice: string | null, models: { id: string }[], defaultModelId = 'core') =>
      renderScreen(
        makeClient({
          operations: {
            'diagnostics.app': vi.fn().mockResolvedValue({
              ...GATEWAY_DIAGNOSTICS,
              gateway: {
                ...GATEWAY_DIAGNOSTICS.gateway,
                defaultModelId,
                modelNotice,
                models,
              },
            }),
          },
        })
      );
    const invitation =
      'No model has a usable provider now. Connect a provider. To use one of your own, choose it in the route of a model.';
    const noCards = show(invitation, []);
    expect(await screen.findByText(invitation)).toBeVisible();
    expect(screen.getByText('No model routes yet')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Edit route' })).not.toBeInTheDocument();
    noCards.unmount();
    const first = show(invitation, [empty]);
    expect(await screen.findByText(invitation)).toBeVisible();
    const core = screen.getByRole('region', { name: 'Core' });
    expect(within(core).getByText('No routes yet.')).toBeVisible();
    expect(within(core).getByRole('button', { name: 'Edit route' })).toBeEnabled();
    first.unmount();
    const working = GATEWAY_DIAGNOSTICS.gateway.models[0]!;
    show(null, [working, empty], working.id);
    expect(await screen.findByText('No routes yet.')).toBeVisible();
    expect(screen.queryByText(invitation)).not.toBeInTheDocument();
    expect(screen.queryByText(/No model is chosen/)).not.toBeInTheDocument();
  });
});

it.each([
  [
    'account-quota',
    'Refresh quota',
    'provider_subscription_provider_unanswered',
    'The provider did not answer. Wait and try later.',
  ],
  [
    'account-use-reset',
    'Use reset',
    'provider_subscription_quota_unanswered',
    'The quota service did not answer. No reset was used.',
  ],
] as const)('explains the confirmed refusal of %s', async (operation, label, code, reason) => {
  const user = userEvent.setup();
  const failed = vi.fn().mockRejectedValue(await coreFailure(503, code, reason));
  renderScreen(
    makeConnectedClient({ operations: { [`provider-subscription.${operation}`]: failed } })
  );
  const card = within(await screen.findByRole('region', { name: 'OpenAI Codex' }));
  await user.click(await card.findByRole('button', { name: label }));
  expect(await card.findByText(reason)).toBeVisible();
});
