import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { coreFailure } from '../../test/operation-failure';
import {
  CODEX_ACCOUNT,
  makeClient,
  makeConnectedClient,
} from './__fixtures__/provider-test-support';
import { renderScreen } from './gateway-test-support';

it.each([
  'The provider refused this login.',
  'OpenKit could not save this login. Check the account before starting another login.',
])('reports the observed login error in guided setup: %s', async (message) => {
  const user = userEvent.setup();
  const client = makeClient({
    operations: {
      'provider-subscription.account-status': vi
        .fn()
        .mockImplementation(async ({ accountSlotId }) =>
          accountSlotId === 'secondary'
            ? { ...CODEX_ACCOUNT, accountSlotId, status: 'error', message }
            : CODEX_ACCOUNT
        ),
    },
  });
  renderScreen(client);
  await user.type(await screen.findByLabelText('Setup Provider id'), 'codex-new');
  await user.type(screen.getByLabelText('Setup account slot'), 'secondary');
  await user.type(screen.getByLabelText('Setup models'), 'gpt-5');
  await user.click(screen.getByRole('button', { name: 'Add subscription Provider' }));
  const setup = within(document.getElementById('guided-subscription-setup')!);
  expect(await setup.findByText(message)).toBeVisible();
  expect(setup.queryByText(/Complete device login/)).toBeNull();
  expect(client.operations['provider-subscription.login-start']).toHaveBeenCalledOnce();
});

it.each([
  [
    'Refresh quota',
    'account-quota',
    409,
    'provider_subscription_account_refresh',
    'Connect or refresh the account.',
  ],
  [
    'Log out',
    'account-logout',
    403,
    'supply_delegation_required',
    'Sign in to OpenKit, or use an administrator Token the server owner has allowed to manage supply.',
  ],
  [
    'Use reset',
    'account-use-reset',
    409,
    'provider_subscription_account_not_connected',
    'Connect the account. No reset was used.',
  ],
  [
    'Use reset',
    'account-use-reset',
    409,
    'provider_subscription_sign_in_again',
    'Sign in again. No reset was used.',
  ],
] as const)(
  'gives the next step for a confirmed %s refusal: %s %i %s',
  async (name, operation, status, code, reason) => {
    const user = userEvent.setup();
    const refused = vi.fn().mockRejectedValue(await coreFailure(status, code, reason));
    renderScreen(
      makeConnectedClient({ operations: { [`provider-subscription.${operation}`]: refused } })
    );
    const account = within(await screen.findByRole('region', { name: 'OpenAI Codex' }));
    if (operation === 'account-logout') await user.click(account.getByText('Account settings'));
    await user.click(await account.findByRole('button', { name }));
    expect(await account.findByText(reason)).toBeVisible();
    expect(account.queryByText(code)).toBeNull();
  }
);
