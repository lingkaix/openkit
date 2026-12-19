import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { deferred } from '../chat/timeline/__fixtures__/tw57fix';

function Address() {
  const { pathname, search, hash } = useLocation();
  return (
    <output aria-label="Address">
      {pathname}
      {search}
      {hash}
    </output>
  );
}

const validCode = 'x'.repeat(43);
const unauthenticated = new ApiCallError(401, 'Sign in', { code: 'core.auth.unauthenticated' });

function open(path = '/?register=1', refusal = unauthenticated) {
  const result = deferred<{ success: boolean }>();
  const completeRegistration = vi.fn(() => result.promise);
  const email = { completeRegistration, signUp: vi.fn(), signIn: vi.fn() };
  const list = vi.fn().mockRejectedValue(refusal);
  const client = {
    auth: { email },
    operations: { 'workspace.list': list },
    core: { meta: async () => ({}) },
  } as unknown as CoreClient;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={cache}>
      <CoreClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
          <Address />
        </MemoryRouter>
      </CoreClientProvider>
    </QueryClientProvider>
  );
  return { cache, email, list, result, user: userEvent.setup() };
}

async function submit() {
  const view = open();
  const { user, email } = view;
  const code = await screen.findByLabelText('Setup code');
  const password = screen.getByLabelText('New password');
  expect(code).toHaveAttribute('type', 'password');
  expect(password).toHaveAttribute('type', 'password');
  const submitButton = screen.getByRole('button', { name: 'Finish setup' });
  await user.type(code, validCode);
  await user.type(screen.getByLabelText('Name'), 'Robin');
  await user.type(password, 'short');
  expect(submitButton).toBeDisabled();
  await user.clear(password);
  await user.type(password, 'example-password');
  await user.click(submitButton);
  expect(email.completeRegistration).toHaveBeenCalledExactlyOnceWith({
    name: 'Robin',
    code: validCode,
    password: 'example-password',
  });
  expect(code).toHaveValue('');
  expect(password).toHaveValue('');
  expect(submitButton).toBeDisabled();
  return view;
}

// Core Identity and the protected Account gate. Completion does not authenticate the recipient.
describe('Invitation setup', () => {
  it('requires a complete setup code and a valid display name before submission', async () => {
    const { user, email } = open();
    const code = await screen.findByLabelText('Setup code');
    const name = screen.getByLabelText('Name');
    const button = screen.getByRole('button', { name: 'Finish setup' });
    await user.type(name, 'Robin');
    await user.type(screen.getByLabelText('New password'), 'example-password');
    await user.type(code, validCode.slice(1));
    expect(button).toBeDisabled();
    await user.type(code, '!');
    expect(button).toBeDisabled();
    expect(code).toHaveAccessibleDescription(/check the setup code/i);
    await user.clear(code);
    await user.type(code, validCode);
    expect(button).toBeEnabled();
    await user.clear(name);
    expect(name).not.toHaveAccessibleDescription(/too long/i);
    await user.paste(' '.repeat(257));
    expect(button).toBeDisabled();
    expect(name).toHaveValue(' '.repeat(257));
    expect(name).toHaveAccessibleDescription(/name is too long.*256/i);
    await user.clear(name);
    await user.paste('a'.repeat(257));
    expect(button).toBeDisabled();
    expect(name).toHaveValue('a'.repeat(257));
    expect(name).toHaveAccessibleDescription(/name is too long.*256/i);
    await user.keyboard('{Backspace}');
    expect(name).toHaveValue('a'.repeat(256));
    expect(name).not.toHaveAccessibleDescription(/too long/i);
    expect(button).toBeEnabled();
    expect(email.completeRegistration).not.toHaveBeenCalled();
  });

  it('uses only the dedicated completion call before normal sign-in', async () => {
    const { user, email, result, cache, list } = await submit();
    expect(cache.getMutationCache().getAll()).toHaveLength(0);
    expect(screen.getByLabelText('Address')).toHaveTextContent('/?register=1');
    result.resolve({ success: true });
    expect(await screen.findByText('Account created. Sign in to continue.')).toBeVisible();
    expect(screen.queryByLabelText('Setup code')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByLabelText('Email')).toHaveValue('');
    expect(screen.getByLabelText('Address')).toHaveTextContent(/^\/$/);
    expect(list).toHaveBeenCalledTimes(1);
    expect(email.signIn).not.toHaveBeenCalled();
    expect(email.signUp).not.toHaveBeenCalled();
  });
  it.each([400, 403, 410])(
    'does not disclose a reason for a refused setup code (%s)',
    async (status) => {
      const { cache, email, result } = await submit();
      result.reject(new ApiCallError(status, `${validCode} example-password`));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Couldn’t finish setup. Check your code or request a new one.'
      );
      expect(document.body.innerHTML).not.toMatch(new RegExp(`${validCode}|example-password`));
      expect(
        JSON.stringify(
          cache
            .getQueryCache()
            .getAll()
            .map((q) => [q.queryKey, q.state])
        )
      ).not.toMatch(new RegExp(`${validCode}|example-password`));
      expect(cache.getMutationCache().getAll()).toHaveLength(0);
      expect(email.completeRegistration).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'Finish setup' })).toBeDisabled();
    }
  );
  it('offers sign-in after an uncertain result without resubmission', async () => {
    const { email, result } = await submit();
    result.reject(new TypeError(validCode));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Couldn’t confirm setup. Try signing in before requesting another code.'
    );
    expect(email.completeRegistration).toHaveBeenCalledTimes(1);
    expect(email.signIn).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(validCode);
  });
  it('does not treat the setup link as authority when admission fails', async () => {
    const { email } = open('/?register=1', new ApiCallError(403, 'Denied'));
    await screen.findByRole('alert');
    expect(screen.queryByLabelText('Setup code')).toBeNull();
    expect(email.completeRegistration).not.toHaveBeenCalled();
  });
  it('does not change the gate on a different route', async () => {
    const { email } = open('/needs-you?register=1');
    await waitFor(() => expect(screen.getByLabelText('Email')).toBeVisible());
    expect(screen.queryByLabelText('Setup code')).toBeNull();
    expect(email.completeRegistration).not.toHaveBeenCalled();
  });
});
