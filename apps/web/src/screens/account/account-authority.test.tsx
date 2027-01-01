import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { AppRoutes } from '../../app/routes';
import { deferred } from '../../test/deferred';
import { RequestNotSentError } from './account-visit';

const denied = new ApiCallError(403, 'Not authorized', { code: 'forbidden' });
const loggedOut = new ApiCallError(401, 'Sign in', { code: 'core.auth.unauthenticated' });
const local = { userId: 'local', credential: { kind: 'local', scope: null } };
const session = { userId: 'first', credential: { kind: 'session', scope: null } };
const personal = { items: [], canManageServerCredentials: false };
const admin = { items: [], canManageServerCredentials: true };

function Location() {
  const { pathname, search, hash } = useLocation();
  return (
    <output aria-label="Address">
      {pathname}
      {search}
      {hash}
    </output>
  );
}

function account(path = '/settings/account') {
  const operations = {
    'workspace.list': vi.fn().mockResolvedValue({ items: [] }),
    'workspace.my-invitation-list': vi.fn().mockResolvedValue({ items: [] }),
    'caller.read': vi.fn().mockResolvedValue(local),
    'credential.list': vi.fn().mockResolvedValue(personal),
    'credential.revoke': vi.fn().mockResolvedValue({ status: 'revoked' }),
    'vault.status': vi.fn().mockRejectedValue(denied),
    'token.my-admin-list': vi.fn().mockResolvedValue({ items: [] }),
    'config.list': vi.fn().mockRejectedValue(denied),
    'provider-subscription.provider-list': vi.fn().mockRejectedValue(denied),
  };
  const email = {
    getSession: vi.fn(),
    signIn: vi.fn().mockResolvedValue({}),
    signOut: vi.fn().mockResolvedValue({ success: true }),
  };
  const client = {
    operations,
    auth: { email },
    core: { meta: vi.fn().mockResolvedValue({}) },
  } as unknown as CoreClient;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function open() {
    render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter initialEntries={[path]}>
            <AppRoutes />
            <Location />
          </MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    );
  }
  return { operations, email, queryClient, open };
}

async function signIn() {
  const form = within(await screen.findByRole('form', { name: 'Account access' }));
  const user = userEvent.setup();
  await user.type(form.getByLabelText('Email'), ['reader', 'example.invalid'].join('@'));
  const password = form.getByLabelText('Password');
  await user.type(password, 'short-lived');
  await user.click(form.getByRole('button', { name: 'Sign in' }));
  expect(password).toHaveValue('');
}

// Core Identity: caller.read and credential.list. Account Gate And My Invitations Projection.
describe('Account authority after admission', () => {
  it('admits zero Workspaces, reads invitations and never asks a local caller for a session', async () => {
    const { operations, email, open } = account();
    open();
    expect(await screen.findByText('Local account')).toBeVisible();
    expect(await screen.findByRole('heading', { name: 'My invitations' })).toBeVisible();
    expect(operations['workspace.my-invitation-list']).toHaveBeenCalledWith({});
    expect(operations['workspace.list'].mock.invocationCallOrder[0]).toBeLessThan(
      operations['caller.read'].mock.invocationCallOrder[0]!
    );
    expect(email.getSession).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Access tokens 0 active' })).toBeEnabled();
  });

  it('shows Server and Administration only with current authority and withdraws both after denial', async () => {
    const { operations, open, queryClient, email } = account();
    operations['caller.read'].mockResolvedValue(session);
    email.getSession.mockResolvedValue({ user: { id: session.userId } });
    const check = deferred<typeof admin>();
    operations['credential.list'].mockReturnValueOnce(check.promise).mockRejectedValue(denied);
    open();
    const nav = within(await screen.findByRole('navigation', { name: 'Settings sections' }));
    expect(nav.queryByText('Server')).toBeNull();
    expect(nav.queryByText('Administration')).toBeNull();
    expect(screen.queryByText('Server administration')).toBeNull();
    await act(async () => check.resolve(admin));
    expect(await screen.findByText('Server administration')).toBeVisible();
    for (const name of [
      'Account',
      'Appearance',
      'New workspace',
      'My channels',
      'Portability',
      'Configuration',
      'App update',
      'Models and providers',
      'Administration',
      'Disable user',
      'Workspace access recovery',
    ]) {
      expect(nav.getByRole('button', { name })).toBeEnabled();
    }
    expect(nav.queryByText('Concept demos')).toBeNull();
    await act(async () => {
      await queryClient.refetchQueries();
    });
    await waitFor(() => expect(screen.queryByText('Server administration')).toBeNull());
    expect(nav.queryByText('Server')).toBeNull();
    expect(nav.queryByText('Administration')).toBeNull();
    expect(nav.queryByText('Disable user')).toBeNull();
    expect(screen.getByRole('button', { name: 'Access tokens' })).toBeEnabled();
  });

  it('does not probe the restricted Vault on an unverified deep link', async () => {
    const { operations, open } = account('/settings/vault-admin');
    operations['credential.list'].mockRejectedValue(denied);
    open();
    await screen.findByText('Local account');
    expect(screen.queryByText('Vault administration')).toBeNull();
    expect(operations['vault.status']).not.toHaveBeenCalled();
  });

  it.each([
    [new RequestNotSentError(), /not sent/i],
    [new ApiCallError(429, 'private-contact'), /too many attempts/i],
    [
      new ApiCallError(401, 'private-contact', { code: 'core.auth.unauthenticated' }),
      /sign-in ended/i,
    ],
    [
      new ApiCallError(403, 'private-contact', { code: 'cors_origin_forbidden' }),
      /open openkit at its own address/i,
    ],
  ] as const)('names the cause of a refused display name: %#', async (failure, message) => {
    const { operations, email, open } = account();
    operations['caller.read'].mockResolvedValue(session);
    email.getSession.mockResolvedValue({ user: { id: 'first', name: 'Current person' } });
    const updateDisplayName = vi.fn().mockRejectedValue(failure);
    Object.assign(email, { updateDisplayName });
    open();
    const name = await screen.findByRole('textbox', { name: 'Display name' });
    await userEvent.clear(name);
    await userEvent.type(name, 'Ada');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(message);
    expect(alert).not.toHaveTextContent(/256 Unicode/);
    expect(alert).not.toHaveTextContent('private-contact');
    expect(updateDisplayName).toHaveBeenCalledWith({ name: 'Ada' });
  });

  it('refreshes a mismatched display name without admitting it to the UI or cache', async () => {
    const { operations, email, open, queryClient } = account();
    operations['caller.read'].mockResolvedValue(session);
    email.getSession
      .mockResolvedValueOnce({ user: { id: 'other', name: 'Wrong person' } })
      .mockResolvedValue({
        user: { id: 'first', name: 'Current person', email: 'private-contact' },
      });
    open();
    expect(await screen.findByText('Current person')).toBeVisible();
    expect(email.getSession).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Wrong person')).toBeNull();
    expect(JSON.stringify(queryClient.getQueriesData({}))).not.toMatch(
      /Wrong person|private-contact/
    );
  });

  it('drops a previous account response that arrives after sign out and sign in', async () => {
    const { operations, email, open, queryClient } = account();
    const old = deferred<unknown>();
    operations['caller.read']
      .mockResolvedValueOnce(session)
      .mockResolvedValue({ ...session, userId: 'second' });
    email.getSession
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue({ user: { id: 'second', name: 'Second person' } });
    open();
    await waitFor(() => expect(email.getSession).toHaveBeenCalledTimes(1));
    operations['workspace.list'].mockRejectedValue(loggedOut);
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('form', { name: 'Account access' });
    operations['workspace.list'].mockResolvedValue({ items: [] });
    await signIn();
    expect(await screen.findByText('Second person')).toBeVisible();
    await act(async () => old.resolve({ user: { id: 'first', name: 'Previous person' } }));
    expect(screen.queryByText('Previous person')).toBeNull();
    expect(JSON.stringify(queryClient.getQueriesData({}))).not.toContain('Previous person');
    expect(screen.getByText('Second person')).toBeVisible();
  });

  it.each([
    [new ApiCallError(401, 'private-contact'), /invitation was sent to, and check the password/i],
    [new ApiCallError(429, 'private-contact'), /too many attempts/i],
    [
      new ApiCallError(403, 'private-contact', { code: 'cors_origin_forbidden' }),
      /open openkit at its own address/i,
    ],
    [new TypeError('private-contact'), /check your connection/i],
  ] as const)(
    'distinguishes a failed sign-in without account disclosure: %#',
    async (failure, message) => {
      const { operations, email, open } = account();
      operations['workspace.list'].mockRejectedValue(loggedOut);
      email.signIn.mockRejectedValue(failure);
      open();
      await signIn();
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(message);
      expect(alert).not.toHaveTextContent('private-contact');
      expect(operations['caller.read']).not.toHaveBeenCalled();
      expect(operations['credential.list']).not.toHaveBeenCalled();
    }
  );

  // DESIGN §3.1: the old destination retains its search and fragment.
  it.each([
    ['/settings/access-tokens', 'Credentials'],
    ['/settings/admin-access', 'My admin access'],
    ['/workspace/vault', 'Vault'],
    ['/settings/vault-admin', 'Vault administration'],
  ])('opens only the requested Account section from %s', async (path, heading) => {
    const { operations, email, open } = account(`${path}?view=compact#details`);
    operations['caller.read'].mockResolvedValue(session);
    email.getSession.mockResolvedValue({ user: { id: 'first', name: 'Current person' } });
    operations['credential.list'].mockResolvedValue({
      ...admin,
      items: [
        {
          kind: 'access-token',
          id: 'owner',
          record: {
            ownerUserId: 'first',
            scope: 'server-admin',
            status: 'active',
            workspaceIds: [],
          },
        },
      ],
    });
    open();
    expect(await screen.findByRole('heading', { name: heading })).toBeVisible();
    expect(screen.getByLabelText('Address')).toHaveTextContent(
      '/settings/account?view=compact#details'
    );
    expect(screen.queryByRole('heading', { name: 'My invitations' })).toBeNull();
    if (path !== '/settings/vault-admin') expect(operations['vault.status']).not.toHaveBeenCalled();
  });

  it('ends only a different active browser sign-in after confirmation and refreshes the inventory', async () => {
    const { operations, open } = account();
    const current = {
      id: 'current-session',
      kind: 'auth-session',
      status: 'active',
      issuedAt: '2026-12-12T09:22:00Z',
      expiresAt: '2027-12-12T09:22:00Z',
      current: true,
    };
    const other = {
      ...current,
      id: 'other-session',
      current: false,
      issuedAt: '2026-12-13T09:22:00Z',
    };
    operations['credential.list']
      .mockResolvedValueOnce({
        ...personal,
        items: [current, other, { ...other, id: 'past-session', status: 'expired' }],
      })
      .mockResolvedValue({ ...personal, items: [current] });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Sign-ins This browser/ }));
    expect(screen.getAllByRole('button', { name: 'End sign-in' })).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'End sign-in' }));
    expect(operations['credential.revoke']).not.toHaveBeenCalled();
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm end sign-in' })
    );
    expect(await screen.findByText('Sign-in ended.')).toBeVisible();
    expect(operations['credential.revoke']).toHaveBeenCalledExactlyOnceWith(
      {
        kind: 'auth-session',
        id: other.id,
      },
      { requestId: expect.any(String) }
    );
    expect(screen.queryByRole('button', { name: 'End sign-in' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
  });
});
