import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { coreFailure } from '../../test/operation-failure';
import { makeClient, renderScreen } from './administration-test-support';

const active = {
  account: {
    userId: 'usr_00000000-0000-7000-8000-000000000001',
    status: 'active',
    displayName: 'Jo',
  },
  invitation: null,
  hasPassword: true,
  waitSeconds: null,
  lastRefusal: { reason: 'server-fault', at: '2026-01-01T12:34:00Z' },
};

async function check(answer: object) {
  const read = vi.fn().mockResolvedValue(answer);
  const user = userEvent.setup();
  renderScreen(makeClient({}, {}, { 'user.sign-in-read': read }));
  await user.click(await screen.findByRole('button', { name: 'Check sign-in' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Check sign-in' }));
  const field = dialog.getByRole('textbox');
  await user.type(field, 'jo@example.org');
  await user.click(dialog.getByRole('button', { name: 'Check' }));
  expect(read.mock.calls[0]?.[0]).toEqual({ selector: { email: 'jo@example.org' } });
  return { user, dialog, field };
}

it('distinguishes present access from a dated refusal and drops the answer on a different search', async () => {
  const { user, dialog, field } = await check(active);
  const access = await dialog.findByText('This account can sign in.');
  const history = dialog.getByText(/server log/i);
  expect(access).toBeVisible();
  expect(history).toHaveTextContent(/^Last refusal since the server started \(.*2026/);
  expect(dialog.getByRole('status')).toContainElement(access);
  expect(dialog.getByRole('status')).toContainElement(history);
  expect(dialog.queryByText(/server-fault/)).toBeNull();
  await user.clear(field);
  expect(dialog.queryByText(/server log/i)).toBeNull();
});

it.each([
  [
    { waitSeconds: 42 },
    'Too many attempts for this account. The person can try again in 42 seconds.',
  ],
  [{ waitSeconds: 1 }, 'Too many attempts for this account. The person can try again in 1 second.'],
  [{ account: { ...active.account, status: 'disabled' } }, /disabled/i],
  [{ hasPassword: false }, /no password/i],
  [
    { account: null, hasPassword: false, invitation: { expiresAt: '2020-01-01T00:00:00Z' } },
    /send a new invitation/i,
  ],
] as const)('shows the current obstacle instead of old history: %j', async (facts, reason) => {
  const { dialog } = await check({ ...active, ...facts });
  expect(await dialog.findByText(reason)).toBeVisible();
  expect(dialog.queryByText(/server log|can sign in\./i)).toBeNull();
});

it('uses an email address to resolve an ambiguous name or find an open invitation', async () => {
  const user = userEvent.setup();
  const reason = 'Only a signed-in person can do this.';
  const read = vi
    .fn()
    .mockResolvedValueOnce({
      account: null,
      hasPassword: false,
      invitation: null,
      waitSeconds: null,
      lastRefusal: null,
    })
    .mockRejectedValueOnce(await coreFailure(403, 'human_session_required', reason));
  renderScreen(makeClient({}, {}, { 'user.sign-in-read': read }));
  await user.click(await screen.findByRole('button', { name: 'Check sign-in' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Check sign-in' }));
  const field = dialog.getByRole('textbox');
  await user.type(field, 'Jo');
  await user.click(dialog.getByRole('button', { name: 'Check' }));
  expect(read.mock.calls[0]?.[0]).toEqual({ selector: { displayName: 'Jo' } });
  expect(await dialog.findByText(/No single account matches this name/)).toHaveTextContent(
    /email address.*open invitation/
  );
  await user.type(field, '@example.org');
  await user.click(dialog.getByRole('button', { name: 'Check' }));
  expect(await dialog.findByText(reason)).toBeVisible();
  expect(dialog.queryByText(/check the name/i)).toBeNull();
});

it('mentions the address when an invalid email is refused without a public reason', async () => {
  const read = vi.fn().mockRejectedValue(await coreFailure(400, 'invalid_request', 'Bad input'));
  const user = userEvent.setup();
  renderScreen(makeClient({}, {}, { 'user.sign-in-read': read }));
  await user.click(await screen.findByRole('button', { name: 'Check sign-in' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Check sign-in' }));
  await user.type(dialog.getByRole('textbox'), 'jo@example');
  await user.click(dialog.getByRole('button', { name: 'Check' }));
  expect(await dialog.findByText(/Check the email address and your access/)).toBeVisible();
});

it('does not infer a current lock from a past refusal', async () => {
  const { dialog } = await check({
    ...active,
    lastRefusal: { ...active.lastRefusal, reason: 'too-many-tries' },
  });
  expect(await dialog.findByText(/network address/i)).toHaveTextContent(/try again/i);
});
